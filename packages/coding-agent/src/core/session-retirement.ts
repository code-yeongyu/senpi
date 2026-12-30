import { constants } from "node:fs";
import { access, lstat, mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { releaseLock, takeLock } from "./lock-owner.ts";
import { isLockError } from "./lockfile-policy.ts";
import { sessionIdFromFile } from "./foreign-session-holders.ts";
import { resolveMovedPath } from "./extensions/builtin/moved-path-guard/resolve.ts";
import { assertValidSessionId } from "./session-manager.ts";
import { writeAtomic } from "./session-sidecar-store.ts";

export interface SessionRetirement {
	readonly retiredAt: string;
	readonly reason: "requested" | "takeover";
}

export class RetirementFault extends Error {
	readonly code: "session_retired" | "retirement_marker_unavailable" | "retirement_store_unavailable";
	/** What a client reads as `errorData`: files named relative to the agent dir, never by host path (senpi#7622). */
	readonly detail: Readonly<Record<string, unknown>>;
	/** The absolute store or marker path, for this host's own log only. */
	readonly path: string | undefined;
	constructor(code: RetirementFault["code"], detail: Readonly<Record<string, unknown>>, path?: string) {
		super(code);
		this.code = code;
		this.detail = detail;
		this.path = path;
	}
}

/** A failed retirement as an RPC client may read it and as this host's log keeps it: raw error text names host paths. */
export function describeRetirementFailure(cause: unknown): {
	readonly errorData: Readonly<Record<string, unknown>>;
	readonly hostLog: string;
} {
	if (!(cause instanceof RetirementFault))
		return { errorData: { detail: "retirement_write_failed" }, hostLog: String(cause) };
	const path = cause.path === undefined ? "" : ` ${cause.path}`;
	return {
		errorData: { detail: cause.code, ...cause.detail },
		hostLog: `${cause.code} ${JSON.stringify(cause.detail)}${path}`,
	};
}

const STORE = "retired-sessions";

function absent(cause: unknown): boolean {
	return cause instanceof Error && "code" in cause && cause.code === "ENOENT";
}

/** A malformed requested id names no marker; the registry refuses it with its own typed code. */
function validId(id: string | undefined): string | undefined {
	if (id === undefined) return undefined;
	try {
		assertValidSessionId(id);
		return id;
	} catch {
		return undefined;
	}
}

/**
 * An id that is not a session id names no marker: only that identity is refused, and no path is ever built from it
 * (senpi#7622).
 */
function locations(agentDir: string, id: string) {
	if (validId(id) === undefined)
		throw new RetirementFault("retirement_marker_unavailable", { action: "repair_session_header" });
	const store = join(agentDir, STORE);
	return { store, marker: join(store, `${id}.json`), markerName: `${STORE}/${id}.json` };
}

async function syncPath(path: string, kind: "directory" | "marker"): Promise<void> {
	// Windows has no directory fsync, and FlushFileBuffers needs a writable file handle.
	if (kind === "directory" && process.platform === "win32") return;
	const file = await open(path, process.platform === "win32" ? "r+" : "r");
	try {
		await file.sync();
	} finally {
		await file.close();
	}
}

export async function readSessionRetirement(agentDir: string, id: string): Promise<SessionRetirement | undefined> {
	const location = locations(agentDir, id);
	return (await storeReadable(location.store)) ? readMarker(location) : undefined;
}

/**
 * `readSessionRetirement` for every id of one listing: each id is checked as it would be alone, the store once, and a
 * marker only where the store exists. A listing of N sessions on a host with no retired session reads one directory,
 * not N.
 */
export async function readSessionRetirements(
	agentDir: string,
	ids: readonly string[],
): Promise<ReadonlyMap<string, SessionRetirement>> {
	const found = new Map<string, SessionRetirement>();
	const located = ids.map((id) => ({ id, location: locations(agentDir, id) }));
	const first = located[0];
	if (first === undefined || !(await storeReadable(first.location.store))) return found;
	await Promise.all(
		located.map(async ({ id, location }) => {
			const retirement = await readMarker(location);
			if (retirement) found.set(id, retirement);
		}),
	);
	return found;
}

/** Whether the retirement store exists; a store that exists but cannot be read is a fault, not an absence. */
async function storeReadable(store: string): Promise<boolean> {
	try {
		if (!(await lstat(store)).isDirectory()) throw new Error("not a directory");
		await access(store, constants.R_OK | constants.X_OK);
		return true;
	} catch (cause) {
		if (absent(cause)) return false;
		throw new RetirementFault(
			"retirement_store_unavailable",
			{ store: STORE, action: "repair_retirement_store" },
			store,
		);
	}
}

async function readMarker({
	marker,
	markerName,
}: ReturnType<typeof locations>): Promise<SessionRetirement | undefined> {
	try {
		let stat: Awaited<ReturnType<typeof lstat>>;
		try {
			stat = await lstat(marker);
		} catch (cause) {
			if (absent(cause)) return undefined;
			throw cause;
		}
		if (!stat.isFile() || stat.size > 4096) throw new Error("invalid retirement marker");
		const value: unknown = JSON.parse(await readFile(marker, "utf8"));
		if (
			typeof value !== "object" ||
			value === null ||
			!("version" in value) ||
			value.version !== 1 ||
			!("reason" in value) ||
			(value.reason !== "requested" && value.reason !== "takeover") ||
			!("retiredAt" in value) ||
			typeof value.retiredAt !== "string" ||
			new Date(value.retiredAt).toISOString() !== value.retiredAt
		)
			throw new Error("invalid retirement marker");
		return { reason: value.reason, retiredAt: value.retiredAt };
	} catch {
		throw new RetirementFault(
			"retirement_marker_unavailable",
			{ marker: markerName, action: "repair_retirement_marker" },
			marker,
		);
	}
}

// Use the transcript owner protocol at the existing lock path. A kill during release leaves the
// successor either a complete record it can reclaim or no lock at all (senpi#8969).
async function takeRetirementLock(path: string): Promise<string> {
	// The ten waits total 10 + 20 + 40 + 80 + 160 + 5 * 250 ms. Count slow identity probes against that budget.
	const deadline = performance.now() + 1_560;
	for (let attempt = 0; ; attempt++) {
		try {
			return await takeLock(path);
		} catch (cause) {
			const remaining = deadline - performance.now();
			if (!isLockError(cause) || attempt >= 10 || remaining <= 0) throw cause;
			await delay(Math.min(10 * 2 ** attempt, 250, remaining));
		}
	}
}

interface HostOpens {
	readonly pending: Map<string, Set<() => void>>;
	readonly graceMs: number;
	readonly signal?: AbortSignal;
	/** What an open refused behind another open of this host is told: the store is not at fault then (senpi#10023). */
	readonly busy: () => Error;
}

/**
 * A restored session can be listed before its host has finished opening it. Queue that host's
 * next open behind this one, then let it take its own lock and read the marker again (senpi#9003).
 */
async function queueOpen(host: HostOpens, id: string): Promise<() => void> {
	host.signal?.throwIfAborted();
	const current = host.pending.get(id);
	const waiters = current ?? new Set<() => void>();
	const leave = () => {
		const next = waiters.values().next().value;
		if (!next) {
			host.pending.delete(id);
			return;
		}
		waiters.delete(next);
		next();
	};
	if (!current) {
		host.pending.set(id, waiters);
		return leave;
	}
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	waiters.add(resolve);
	const timer = setTimeout(() => reject(host.busy()), host.graceMs);
	try {
		await raceWithAbortSignal(promise, host.signal);
		host.signal?.throwIfAborted();
		return leave;
	} catch (cause) {
		// If release already handed us the turn before the abort, pass it on.
		if (!waiters.delete(resolve)) leave();
		throw cause;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Waits for the open of `id` this host is running, whoever started it, and changes nothing (senpi#9599). It returns at
 * once when none runs, and also when the open fails or outlasts `graceMs`: the caller looks at what is loaded then.
 */
export async function afterRunningOpen(host: Omit<HostOpens, "busy">, id: string): Promise<void> {
	if (!host.pending.has(id)) return;
	const busy = () => new Error("the open is still running");
	const leave = await queueOpen({ ...host, busy }, id).catch(() => undefined);
	leave?.();
}

/** Serialize retirement and physical open for this durable identity across independent processes. */
async function lockRetirement(agentDir: string, id: string, host?: HostOpens) {
	const { store, marker } = locations(agentDir, id);
	const unavailable = () =>
		new RetirementFault(
			"retirement_store_unavailable",
			{ store: STORE, action: "check_retirement_store_and_retry" },
			store,
		);
	const leave = host && (await queueOpen(host, id));
	try {
		if (await mkdir(store, { mode: 0o700, recursive: true })) await syncPath(agentDir, "directory");
		const path = `${marker}.lock`;
		const owner = await takeRetirementLock(path);
		let releasing: Promise<void> | undefined;
		const assertHeld = async () => {
			if (releasing || (await readFile(path, "utf8").catch(() => undefined)) !== owner) throw unavailable();
		};
		const persist = async (retirement: SessionRetirement) => {
			await assertHeld();
			await writeAtomic(marker, JSON.stringify({ version: 1, ...retirement }), "retirement");
			await syncPath(marker, "marker");
			await syncPath(store, "directory");
		};
		return {
			release: () => (releasing ??= releaseLock(path, owner).finally(leave)),
			assertHeld,
			persist,
			read: () => readSessionRetirement(agentDir, id),
			clear: async () => {
				await unlink(marker);
				await syncPath(store, "directory");
			},
			record: async (reason: SessionRetirement["reason"]) => {
				const previous = await readSessionRetirement(agentDir, id);
				if (previous) return { retirement: previous, alreadyRetired: true };
				const retirement = { retiredAt: new Date().toISOString(), reason };
				await persist(retirement);
				return { retirement, alreadyRetired: false };
			},
		};
	} catch {
		leave?.();
		throw unavailable();
	}
}

/** Decide whether this call created the marker under the same lock that protects the write. */
export async function recordRetirementWithStatus(agentDir: string, id: string, reason: SessionRetirement["reason"]) {
	const lock = await lockRetirement(agentDir, id);
	try {
		return await lock.record(reason);
	} finally {
		await lock.release();
	}
}

/** Records retirement under the identity's lock; an identity already retired keeps its first record. */
export async function recordRetirement(agentDir: string, id: string, reason: SessionRetirement["reason"]) {
	return (await recordRetirementWithStatus(agentDir, id, reason)).retirement;
}

/** Retires a transcript without starting its host or loading its extensions. Does not stop a live turn. */
export async function retireSession(options: {
	readonly agentDir: string;
	readonly sessionPath?: string;
	readonly reason: SessionRetirement["reason"];
}): Promise<SessionRetirement | { readonly reason: "memory_only" }> {
	if (options.sessionPath === undefined) return { reason: "memory_only" };
	const id = await sessionIdFromFile(options.sessionPath);
	if (id === undefined) throw new Error("Retirement requires a session transcript with a durable header");
	return recordRetirement(options.agentDir, id, options.reason);
}

/** Puts back the marker of a reopen that failed after it had given the identity on; a newer record is kept. */
async function restoreRetirement(agentDir: string, id: string, recorded: SessionRetirement, host?: HostOpens) {
	// The failed open may have been cancelled; its marker is restored all the same.
	const queue = host && { pending: host.pending, graceMs: host.graceMs, busy: host.busy };
	const lock = await lockRetirement(agentDir, id, queue);
	try {
		if (!(await lock.read())) await lock.persist(recorded);
	} finally {
		await lock.release();
	}
}

/** Hold the identity across physical admission; a loaded session consumes its marker, a failed open restores it. */
export async function admitRetirement(
	agentDir: string | undefined,
	target: { readonly sessionPath?: string; readonly durableSessionId?: string },
	explicit = false,
	host?: HostOpens,
) {
	if (!agentDir) return undefined;
	const id =
		(target.sessionPath && (await sessionIdFromFile(resolveMovedPath(target.sessionPath)))) ??
		validId(target.durableSessionId);
	if (!id) {
		// A fresh open has no identity to check yet, but may not claim a working store when the store itself is broken.
		const store = join(agentDir, STORE);
		try {
			if (!(await lstat(store)).isDirectory()) throw new Error("not a directory");
			await access(store, constants.R_OK | constants.X_OK);
		} catch (cause) {
			if (!absent(cause))
				throw new RetirementFault(
					"retirement_store_unavailable",
					{ store: STORE, action: "repair_retirement_store" },
					store,
				);
		}
		return undefined;
	}
	const lock = await lockRetirement(agentDir, id, host);
	try {
		const recorded = await lock.read();
		if (recorded && !explicit) throw new RetirementFault("session_retired", { ...recorded });
		let consuming = false;
		let released = false;
		const release = () => {
			released = true;
			return lock.release();
		};
		return {
			id,
			async check(actualId: string | undefined) {
				await lock.assertHeld();
				if (actualId && actualId !== id) throw new Error("session identity changed during retirement admission");
			},
			async consume() {
				await lock.assertHeld();
				if (!recorded) return;
				consuming = true;
				await lock.clear();
			},
			/** `sessionSurvives`: others hold the session this open reopened, so it stays reopened. */
			async rollback(sessionSurvives = false) {
				try {
					if (!consuming || !recorded || sessionSurvives) return;
					if (released) await restoreRetirement(agentDir, id, recorded, host);
					else await lock.persist(recorded);
				} finally {
					await release();
				}
			},
			release,
		};
	} catch (cause) {
		await lock.release();
		throw cause;
	}
}
