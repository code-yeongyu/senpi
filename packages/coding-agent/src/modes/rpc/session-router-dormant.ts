/**
 * Retained sessions parked on this endpoint and not loaded (senpi#7609): a restart's park of a session with no work,
 * an idle-sweep park, an unload, and an inherited live park the restore has not reopened yet all end here alike. `list_sessions` keeps listing each one as a `dormant` row, so a
 * client that finds sessions through the listing still reaches it, and a command that brings work loads it under the
 * listed handle first. A read does not load it: it answers as for any handle nothing is loaded under.
 */
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { sessionHeaderFromFile } from "../../core/foreign-session-holders.ts";
import { parseThreadSettledBy } from "../../core/session-settled.ts";
import { describeRetirementFailure, readSessionRetirement, RetirementFault } from "../../core/session-retirement.ts";
import { EMPTY_SESSION_CONTEXT } from "../../core/extensions/types.ts";
import {
	clearParkedSessionIfUnchanged,
	type HandoverParkedEntry,
	readHandoverParkedSessions,
} from "./host-handover-parked.ts";
import { residentWriterProbe } from "./host-handover-resident-writer.ts";
import { classifyRpcMethod } from "./method-classes.ts";
import type { RpcCommand, RpcResponse } from "./rpc-types.ts";
import { ATTACH_GATE_EXEMPT } from "./session-attachment-gate.ts";
import { publishedSessionContext } from "./session-context-patch.ts";
import { claimDormantClose, dormantClosing, dormantHandle, dormantPathOf } from "./session-dormant-handles.ts";
import { canonicalSessionPath } from "./session-path-key.ts";
import { outsideThisMachine } from "./session-path-on-this-machine.ts";
import type { RpcSessionRow } from "./session-registry-types.ts";
import type { RouterContext } from "./session-router-context.ts";
import { error } from "./session-router-errors.ts";
import { reopenParked } from "./session-router-reopen.ts";

/** A park being loaded for a client, by the key of its path. */
interface RunningWake {
	readonly durableSessionId?: string;
	readonly loaded: Promise<RpcResponse | undefined>;
}
const wakes = new WeakMap<RouterContext, Map<string, RunningWake>>();
const writerProbes = new WeakMap<RouterContext, ReturnType<typeof residentWriterProbe>>();

const key = (sessionPath: string): string => canonicalSessionPath(sessionPath, outsideThisMachine);

interface CheckedPark {
	readonly park: HandoverParkedEntry;
	readonly createdAt?: string;
}

interface ListedHeader {
	readonly version: string;
	readonly id: string;
	readonly timestamp?: string;
}

// Cache just the two header fields used by listings, never a park, writer verdict or retirement.
// Replace the map after each poll so removed sessions do not accumulate on a long-lived host.
const listedHeaders = new WeakMap<RouterContext, Map<string, ListedHeader>>();

async function listingHeader(path: string, previous: ListedHeader | undefined, next: Map<string, ListedHeader>) {
	const file = await stat(path, { bigint: true }).catch((cause: unknown) => {
		if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
		throw cause;
	});
	if (!file?.isFile()) return undefined;
	const version = `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
	if (previous?.version === version) {
		await access(path, constants.R_OK);
		next.set(path, previous);
		return previous;
	}
	const header = await sessionHeaderFromFile(path);
	if (header) next.set(path, { version, id: header.id, timestamp: header.timestamp });
	return header;
}

/**
 * Parks not held by a process that still runs them (a draining predecessor's resident stamp), and not retired: a retired
 * session's park is stale, so it is cleared here, where the listing and both wake paths read parks (senpi#8094). A park
 * whose retirement marker cannot be read throws the `RetirementFault` for a listing (the listing answers it
 * typed); any other failure to read one park (its session file unreadable) only leaves that park out, logged and never
 * woken unproven, as the restart restore keeps it closed (senpi#7622), so the other parks are still listed and woken.
 */
async function parksNotHeld(host: RouterContext, listing?: Map<string, ListedHeader>): Promise<CheckedPark[]> {
	const dir = host.handoverParkedDir;
	if (dir === undefined || host.draining) return [];
	const agentDir = host.registry.agentDir ?? host.defaults.agentDir;
	const previous = listing && listedHeaders.get(host);
	const kept: CheckedPark[] = [];
	for (const park of await unheldParks(host, dir)) {
		let checked: Awaited<ReturnType<typeof inspectPark>>;
		try {
			checked = await inspectPark(agentDir, park, listing, previous?.get(park.sessionPath));
		} catch (cause) {
			if (cause instanceof RetirementFault && listing) throw cause;
			const why = cause instanceof RetirementFault ? describeRetirementFailure(cause).hostLog : String(cause);
			process.stderr.write(`senpi rpc kept parked session ${park.sessionPath} closed: ${why}\n`);
			continue;
		}
		if (checked.retiredId !== undefined) await clearParkedSessionIfUnchanged(dir, park);
		else kept.push(checked);
	}
	return kept;
}

/** The header already read for retirement also supplies the creation time, never the rehost time. */
async function inspectPark(
	agentDir: string | undefined,
	park: HandoverParkedEntry,
	listing?: Map<string, ListedHeader>,
	previous?: ListedHeader,
): Promise<CheckedPark & { readonly retiredId?: string }> {
	const header = listing
		? await listingHeader(park.sessionPath, previous, listing)
		: await sessionHeaderFromFile(park.sessionPath);
	const id = header?.id ?? park.durableSessionId;
	if (agentDir !== undefined && id !== undefined && (await readSessionRetirement(agentDir, id)) !== undefined)
		return { park, retiredId: id };
	const created = typeof header?.timestamp === "string" ? Date.parse(header.timestamp) : Number.NaN;
	return Number.isFinite(created) ? { park, createdAt: new Date(created).toISOString() } : { park };
}

/**
 * `retire_session` drops the park of the session it retired at once, whichever path spelling the park was recorded under
 * (it is matched by the id its file names), so no listing or wake reads it again (senpi#8094).
 */
export async function clearRetiredParks(host: RouterContext, durableSessionId: string): Promise<void> {
	const dir = host.handoverParkedDir;
	const agentDir = host.registry.agentDir ?? host.defaults.agentDir;
	if (dir === undefined || agentDir === undefined || host.draining) return;
	for (const park of await unheldParks(host, dir))
		// A park whose retirement cannot be read here is not this one's to clear; the listing reports it.
		if ((await inspectPark(agentDir, park).catch(() => undefined))?.retiredId === durableSessionId)
			await clearParkedSessionIfUnchanged(dir, park);
}

async function unheldParks(host: RouterContext, dir: string): Promise<HandoverParkedEntry[]> {
	const parks = await readHandoverParkedSessions(dir);
	let alive = writerProbes.get(host);
	if (alive === undefined) {
		alive = residentWriterProbe();
		writerProbes.set(host, alive);
	}
	const probe = alive;
	const held = await Promise.all(
		parks.map((park) => (park.residentWriter === undefined ? false : probe(park.residentWriter))),
	);
	return parks.filter((_, index) => !held[index]);
}

/** Return the canonical path for an unloaded park so handle reservation need not resolve it again. */
function parkIsUnloaded(host: RouterContext, rows: readonly RpcSessionRow[]) {
	const loaded = new Set(rows.flatMap((row) => (row.sessionPath === undefined ? [] : [key(row.sessionPath)])));
	return (park: HandoverParkedEntry) => {
		const path = key(park.sessionPath);
		return host.routes.hasCanonicalPath(path) || loaded.has(path) ? undefined : path;
	};
}

/**
 * Parks neither loaded nor routed here, nor held by a process that still runs them. An inherited live park is one:
 * until the restore reopens it, it is listed and woken like any other, so a restarted host lists every retained
 * session from its first `list_sessions` on.
 */
async function parksNotLoaded(host: RouterContext) {
	const parks = (await parksNotHeld(host)).map(({ park }) => park);
	const rows = host.registry.list();
	return { parks: parks.length ? parks.filter(parkIsUnloaded(host, rows)) : parks, rows };
}

/** A park with its session file on disk, read ahead of the listing that decides whether it is dormant. */
export interface ListablePark extends CheckedPark {
	readonly mtimeMs: number;
}

/**
 * Every park a listing may name as dormant, with its file read. Whether it is dormant is decided by `dormantRows`
 * against the loaded rows the listing publishes, read after this resolves: a session whose open registers while these
 * reads are in flight (the restore's, a client's wake) is then listed once, by its loaded row (senpi#7615).
 */
export async function listableParks(host: RouterContext): Promise<ListablePark[]> {
	const listable: ListablePark[] = [];
	const next = new Map<string, ListedHeader>();
	for (const checked of await parksNotHeld(host, next)) {
		const file = await stat(checked.park.sessionPath).catch(() => undefined);
		if (file !== undefined) listable.push({ ...checked, mtimeMs: file.mtimeMs });
	}
	listedHeaders.set(host, next);
	return listable;
}

/** The dormant rows of `parks` beside the loaded `rows` of the same listing; synchronous, so both are one snapshot. */
export function dormantRows(
	host: RouterContext,
	parks: readonly ListablePark[],
	rows: readonly RpcSessionRow[],
): RpcSessionRow[] {
	if (parks.length === 0) return [];
	const isUnloaded = parkIsUnloaded(host, rows);
	const now = Date.now();
	return parks.flatMap(({ park, createdAt, mtimeMs }) => {
		const path = isUnloaded(park);
		const sessionId = path === undefined ? undefined : dormantHandle(host, path);
		if (sessionId === undefined) return [];
		return [
			{
				...dormantRow(park, sessionId, Math.max(0, Math.round(now - mtimeMs))),
				...(createdAt !== undefined && { createdAt }),
				updatedAt: new Date(mtimeMs).toISOString(),
			},
		];
	});
}

function dormantRow(park: HandoverParkedEntry, sessionId: string, idleMs: number): RpcSessionRow {
	const listing = park.listing;
	const settled = listing?.settled === true;
	const settledBy = settled ? parseThreadSettledBy(listing?.settledBy) : undefined;
	return {
		sessionId,
		...(park.durableSessionId !== undefined ? { durableSessionId: park.durableSessionId } : {}),
		sessionPath: park.sessionPath,
		cwd: park.cwd ?? "",
		...(typeof listing?.name === "string" ? { name: listing.name } : {}),
		status: "open",
		attachments: 0,
		retain_on_disconnect: park.retainOnDisconnect,
		kind: park.sessionKind ?? "interactive",
		context: publishedSessionContext(park.sessionContext ?? EMPTY_SESSION_CONTEXT, park.contextOverlay),
		idleMs,
		tool_child: { state: "none" },
		archived: listing?.archived === true,
		settled,
		...(settledBy !== undefined ? { settledBy } : {}),
		activity: "idle",
		...(park.model !== undefined ? { model: { provider: park.model.provider, id: park.model.modelId } } : {}),
		dormant: true,
	};
}

function wake(host: RouterContext, park: HandoverParkedEntry): Promise<RpcResponse | undefined> {
	let inFlight = wakes.get(host);
	if (inFlight === undefined) {
		inFlight = new Map();
		wakes.set(host, inFlight);
	}
	const path = key(park.sessionPath);
	if (dormantClosing(host, path)) return Promise.resolve(error(undefined, "open_session", "session_closing"));
	const running = inFlight.get(path);
	if (running !== undefined) return running.loaded;
	const loaded = reopenParked(host, park, true).finally(() => inFlight.delete(path));
	inFlight.set(path, { durableSessionId: park.durableSessionId, loaded });
	return loaded;
}

/** An unloaded park and the registry snapshot used to identify it before admission. */
export interface DormantEnd {
	readonly path: string;
	readonly park: HandoverParkedEntry;
	readonly rows: readonly RpcSessionRow[];
}

/** Resolve a listed handle once. Unattached reads and teardown never start a runtime. */
export function wakeForCommand(
	host: RouterContext,
	command: RpcCommand,
): Promise<RpcResponse | DormantEnd | undefined> | undefined {
	const sessionId = "sessionId" in command ? command.sessionId : undefined;
	if (typeof sessionId !== "string" || host.registry.peek(sessionId) !== undefined) return undefined;
	const path = dormantPathOf(host, sessionId);
	if (path === undefined || (ATTACH_GATE_EXEMPT.has(command.type) && classifyRpcMethod(command) === "observe"))
		return undefined;
	return parksNotLoaded(host).then(async ({ parks, rows }) => {
		const park = parks.find((candidate) => key(candidate.sessionPath) === path);
		if (!park || dormantPathOf(host, sessionId) !== path) return undefined;
		if (command.type === "close_session" || command.type === "unload_session") return { path, park, rows };
		const refused = await wake(host, park);
		return refused?.success === false ? error(command.id, command.type, refused.error) : undefined;
	});
}

/**
 * The handle of the parked session `durableSessionId` names once it is loaded here (an attach by durable id with a
 * handle from another generation); undefined when neither a park nor a loaded session has it. Another attach can have
 * begun or finished loading it since this one was first refused (senpi#9597): then no park names it any more, and this
 * one joins that load.
 */
export async function wakeByDurableId(host: RouterContext, durableSessionId: string): Promise<string | undefined> {
	const park = (await parksNotLoaded(host)).parks.find((entry) => entry.durableSessionId === durableSessionId);
	if (park === undefined) {
		const running = [...(wakes.get(host)?.values() ?? [])].find((one) => one.durableSessionId === durableSessionId);
		if ((await running?.loaded) !== undefined) return undefined;
	} else {
		const refused = await wake(host, park);
		if (refused !== undefined) {
			const why = refused.success === false ? refused.error : "open_failed";
			process.stderr.write(`senpi rpc attach could not load parked session ${park.sessionPath}: ${why}\n`);
			return undefined;
		}
	}
	return host.registry.list().find((row) => row.durableSessionId === durableSessionId)?.sessionId;
}

/**
 * A dormant handle owns only a park, never a runtime or an attachment (senpi#8554). Recheck the park after
 * listing and claim that same handle before any write. A stale or now-loaded handle gets the normal gates.
 */
export function claimDormantEnd(
	host: RouterContext,
	command: Extract<RpcCommand, { type: "close_session" | "unload_session" }>,
	{ path, park }: DormantEnd,
) {
	const dir = host.handoverParkedDir;
	if (dir === undefined) return error(command.id, command.type, "unknown_session");
	if (host.draining || host.conditionalDrain) return error(command.id, command.type, "host_draining");
	if (wakes.get(host)?.has(path)) return error(command.id, command.type, "session_busy");
	const finish = claimDormantClose(host, path, command.sessionId);
	if (!finish) return error(command.id, command.type, "session_closing");
	let cleared = false;
	return {
		async clear(response: RpcResponse) {
			cleared = await clearParkedSessionIfUnchanged(dir, park);
			return cleared ? response : error(command.id, command.type, "session_busy");
		},
		release: () => finish(cleared),
	};
}
