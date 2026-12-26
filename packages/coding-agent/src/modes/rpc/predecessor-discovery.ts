import { join } from "node:path";
import { processIsLive } from "../../utils/process-identity.ts";
import { generationPaths, hostDaemonDirectoryPaths } from "./host-daemon-paths.ts";
import { readJsonObject } from "./host-state-json.ts";
import { readHandoverParkedSessions } from "./host-handover-parked.ts";
import { readSessionPathClaims } from "./host-reservations.ts";
import { hostGeneration } from "./protocol-identity.ts";
import {
	PredecessorPeer,
	RouteDisconnected,
	type RouteEndpoint,
	RouteTimedOut,
	routeEndpointGone,
} from "./predecessor-peer.ts";
import type { RouteTable } from "./predecessor-route-table.ts";
import { isRoutedSessionRow } from "./predecessor-wire.ts";
import { authRecord } from "./rpc-auth-proof.ts";
import { canonicalSessionPathAsync } from "./session-path-on-this-machine.ts";
import { SOCKET_HANDSHAKE_TIMEOUT_MS } from "./socket-transport.ts";

/** How long a listing waits for a predecessor's answer: as long as its handshake may take. */
export const PREDECESSOR_DISCOVERY_TIMEOUT_MS = SOCKET_HANDSHAKE_TIMEOUT_MS;

/**
 * Discovery is read-only: no route peer used for a list counts as an attachment or opens a runtime. A predecessor
 * that cannot answer (it exited mid-request, as a drain ends, or it stalled) contributes no rows; it never fails
 * the successor's own listing (senpi#7098).
 */
export async function discoverRoutes(table: RouteTable): Promise<void> {
	const host = table.host;
	const dir = host.handoverParkedDir;
	const keyRoot = host.defaults.agentDir;
	const self = host.defaults.hostContext?.host_instance;
	if (
		!dir ||
		!keyRoot ||
		!self ||
		host.draining ||
		!hostGeneration(process.env) ||
		(!host.inheritedHandover?.predecessorDraining && !table.byId.size)
	)
		return;
	if ((await readJsonObject(join(dir, "host.pid")))?.instance_id !== self) return;
	const owners = new Map<string, Set<string>>();
	for (const { owner } of await readSessionPathClaims(join(dir, "reservations"))) {
		if (owner.instanceId === self || !owner.strict_transfer || !/^[a-zA-Z0-9_-]+$/.test(owner.instanceId)) continue;
		const paths = owners.get(owner.instanceId) ?? new Set();
		paths.add(owner.sessionPath);
		owners.set(owner.instanceId, paths);
	}
	await Promise.all(
		[...owners].map(async ([instanceId, paths]) => {
			const file = await readJsonObject(join(dir, "generations", instanceId, "route.json"));
			if (typeof file?.socket !== "string" || typeof file.launchId !== "string") {
				// An exited generation's route record can be gone before its claims are pruned.
				if (await generationGone(dir, instanceId)) forgetIdleRoutes(table, instanceId);
				return;
			}
			await listPredecessor(table, { socket: file.socket, launchId: file.launchId, instanceId, keyRoot }, paths);
		}),
	);
	const unclaimed = [...table.byId.values()].filter(
		(r) => !owners.get(r.endpoint.instanceId)?.has(r.path) && !r.attachments.size && !r.switching,
	);
	if (unclaimed.length) {
		const parked = new Set(
			await Promise.all(
				(await readHandoverParkedSessions(dir)).map((entry) => canonicalSessionPathAsync(entry.sessionPath)),
			),
		);
		// A parked route stays while its predecessor runs, so the successor reopens the park under the same handle
		// (senpi#7098); once that predecessor has ended nothing serves it, and keeping it would list the park as open on a
		// dead instance and hide its dormant row (senpi#8551).
		const ended = new Map<string, Promise<boolean>>();
		for (const route of unclaimed) {
			const instanceId = route.endpoint.instanceId;
			if (parked.has(route.path)) {
				if (!ended.has(instanceId)) ended.set(instanceId, generationGone(dir, instanceId));
				if (!(await ended.get(instanceId))) continue;
			}
			if (!route.attachments.size && !route.switching && table.holds(route)) table.forget(route);
		}
	}
}

async function listPredecessor(table: RouteTable, endpoint: RouteEndpoint, paths: ReadonlySet<string>): Promise<void> {
	let peer: PredecessorPeer | undefined;
	try {
		peer = await PredecessorPeer.connect(
			endpoint,
			() => {},
			() => {},
		);
		const answer = await peer.request(
			{ type: "list_sessions", include_workers: true },
			PREDECESSOR_DISCOVERY_TIMEOUT_MS,
		);
		const rows = authRecord(answer.data)?.sessions;
		if (!Array.isArray(rows)) return;
		const localPaths = new Set(
			await Promise.all(
				table.host.registry
					.list()
					.flatMap((row) => (row.sessionPath ? [canonicalSessionPathAsync(row.sessionPath)] : [])),
			),
		);
		for (const row of rows) {
			if (!isRoutedSessionRow(row) || !row.sessionPath || row.status !== "open") continue;
			const path = await canonicalSessionPathAsync(row.sessionPath);
			if (!paths.has(path) || localPaths.has(path)) continue;
			const route = table.route(path, endpoint);
			route.upstream = row.sessionId;
			route.row = row;
			route.generation = peer.generation;
		}
	} catch (cause) {
		const dir = table.host.handoverParkedDir;
		if (routeEndpointGone(cause) && dir && (await generationGone(dir, endpoint.instanceId)))
			forgetIdleRoutes(table, endpoint.instanceId);
		// Socket unlink, child exit and a stall all race the list: none of them is this listing's failure.
		if (unanswered(cause)) return;
		// A bad proof is not proof of exit: nothing is routed through it, and the refusal stays on record.
		process.stderr.write(
			`senpi rpc: predecessor ${endpoint.instanceId} gave no session list: ${cause instanceof Error ? cause.message : String(cause)}\n`,
		);
	} finally {
		peer?.close();
	}
}

/**
 * A predecessor whose route endpoint is gone serves nothing any more (senpi#8551). Its idle routes would keep listing
 * the sessions it parked as open on an instance that no longer exists, hide their dormant rows, and keep every listing
 * running discovery. Only a gone endpoint of a generation whose process is gone forgets: a timeout is not proof of
 * exit, and a live predecessor's auth filter also ends a handshake (rpc-public-auth.ts). A route with an attachment
 * (one in flight included: `connection` records it before its first await) or a pending switch stays, because that
 * switch reopens the park locally under the same handle (senpi#7098).
 */
function forgetIdleRoutes(table: RouteTable, instanceId: string): void {
	for (const route of [...table.byId.values()])
		if (route.endpoint.instanceId === instanceId && !route.attachments.size && !route.switching && table.holds(route))
			table.forget(route);
}

/**
 * Whether generation `instanceId` has provably ended: neither its supervisor's nor its host child's pid record names a
 * live process. A recycled pid reads as alive, which only keeps a route a little longer; a missing record reads as
 * ended only when both are missing or name no live process.
 */
async function generationGone(daemonDir: string, instanceId: string): Promise<boolean> {
	const generation = generationPaths(hostDaemonDirectoryPaths(daemonDir), instanceId);
	for (const file of [generation.pidFile, generation.childPidFile]) {
		const pid = (await readJsonObject(file))?.pid;
		if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && processIsLive(pid)) return false;
	}
	return true;
}

function unanswered(cause: unknown): boolean {
	return cause instanceof RouteDisconnected || cause instanceof RouteTimedOut || routeEndpointGone(cause);
}
