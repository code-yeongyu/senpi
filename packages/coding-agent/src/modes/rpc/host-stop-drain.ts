/**
 * `stopHost({ drain: true })`: asking a generation to finish its work and leave (senpi#3653).
 *
 * A drain ends no work, so it is permitted against any generation whose record PROVES the process
 * serving this endpoint (pid + start time, I1) - the current one by default, or one NAMED by instance
 * id, which is how a client reaches a superseded generation still holding its sessions' path claims.
 *
 * Two channels exist, and the choice is made on evidence, never on platform:
 *
 * - the drain REQUEST file (host-stop-intent.ts), used whenever the generation advertises it reads
 *   one AND that advertisement names the very pid just proven. It needs no signal, so it is the only
 *   channel a win32 generation has, and the one every current generation is asked through;
 * - SIGUSR1, kept for a generation from before the request existed, and only where the signal drains:
 *   POSIX, a host that advertises the legacy `generation_handoff`, and the generation that host actually
 *   is. A named generation the endpoint does not answer as is never signalled, and neither is a host that
 *   grants its own handoffs (senpi#7044): it ignores a bare SIGUSR1 and is asked through its request.
 *
 * Anything else is refused (`drain_unsupported`) rather than sent a signal whose default disposition
 * would terminate it. `waitMs` turns the request into "drained and gone": the answer then says whether
 * the process exited within the bound, judged only on positive evidence (the pid is gone, or now
 * names a different process); an identity that cannot be read is not an exit.
 *
 * The answer waits, briefly, until the generation holds its open sessions (`drain-held.json`): only a run cut after
 * that continues at the next open (senpi#8500), so a caller that ends the host next must not outrun it.
 */
import {
	ProcessIdentityUnreadableError,
	processIsLive,
	processMatchesPidFile,
	readProcessStartTime,
} from "../../utils/process-identity.ts";
import { matchesExactStart } from "../../utils/process-start-identity.ts";
import { generationPaths, type HostDaemonPaths } from "./host-daemon-paths.ts";
import {
	isGenerationId,
	provenOwner,
	readGenerationRegistration,
	readHostRegistration,
} from "./host-daemon-registration.ts";
import { handoffSupport } from "./host-decision.ts";
import { legacyStderrLog, provenLegacyOwner } from "./host-legacy.ts";
import { provesHost, signalProven } from "./host-signal-proof.ts";
import { probeProtocolInfo } from "./host-probe.ts";
import { isIdentityRefusal, probeOrIdentityRefusal } from "./host-identity-refusal.ts";
import { readJsonObject } from "./host-state-json.ts";
import { readDrainWatch, writeDrainRequest } from "./host-stop-intent.ts";
import { isRecord, requestOnSocket } from "./host-socket-request.ts";
import type { ConditionalDrainRefusal } from "./host-conditional-drain.ts";
import type { RpcEndpointAuthErrorCode } from "./rpc-auth-proof.ts";
import type { StopDiagnostics } from "./host-stop-diagnostics.ts";

export interface DrainHostOptions {
	readonly diagnostics?: StopDiagnostics;
	readonly socket: string;
	/** Drain this generation instead of the one the pointer names. */
	readonly instanceId?: string;
	readonly ifIdle?: boolean;
	/** Wait up to this long for the drained generation to exit, and report whether it did. */
	readonly waitMs?: number;
	readonly timeoutMs?: number;
}

export type DrainHostResult =
	| {
			readonly action: "drained";
			readonly pid: number;
			readonly instanceId?: string;
			/** Present when the caller waited: whether the generation's process exited within `waitMs`. */
			readonly exited?: boolean;
	  }
	| { readonly action: "refuse"; readonly reason: ConditionalDrainRefusal }
	/** The host answered but could not be proven: it is never signalled (omo#15197). */
	| { readonly action: "refuse"; readonly reason: RpcEndpointAuthErrorCode; readonly detail: string };

const EXIT_POLL_MS = 100;
/** A healthy host holds its sessions within milliseconds of the request; a stalled one must not stall its asker. */
const HELD_WAIT_MS = 1_500;
const HELD_POLL_MS = 10;

export async function drainHost(paths: HostDaemonPaths, options: DrainHostOptions): Promise<DrainHostResult> {
	const named = options.instanceId;
	if (named !== undefined && !isGenerationId(named)) return { action: "refuse", reason: "unknown_owner" };
	const report = options.diagnostics?.onRegistration;
	const registered =
		named === undefined
			? await readHostRegistration(paths, report)
			: await readGenerationRegistration(paths, named, report);
	const owner = await provenOwner(registered, options.socket, report);
	if (options.ifIdle === true) {
		if (named === undefined || owner === undefined) return { action: "refuse", reason: "unknown_owner" };
		const reply = await requestOnSocket(
			options.socket,
			{ type: "drain_if_idle", instanceId: named },
			options.timeoutMs ?? 10_000,
		);
		if (isRecord(reply)) {
			if (reply.action === "drained") return drained(owner, options.waitMs);
			if (
				reply.action === "refuse" &&
				(reply.reason === "unknown_owner" ||
					reply.reason === "drain_unsupported" ||
					reply.reason === "host_busy" ||
					reply.reason === "host_attached")
			)
				return { action: "refuse", reason: reply.reason };
		}
		// No signal/file fallback: an older or unanswered host cannot prove it was idle.
		return { action: "refuse", reason: "drain_unsupported" };
	}
	if (owner !== undefined && (await askThroughRequest(paths, owner.instanceId, owner.pid))) {
		return drained({ ...owner }, options.waitMs);
	}
	if (named !== undefined && owner === undefined) return { action: "refuse", reason: "unknown_owner" };
	const record = owner ?? (await provenLegacyOwner(paths, options.socket));
	const pid = record?.pid;
	if (record === undefined || pid === undefined) return { action: "refuse", reason: "unknown_owner" };
	const host = await probeOrIdentityRefusal(() => probeProtocolInfo(options.socket, options.timeoutMs ?? 10_000));
	if (isIdentityRefusal(host)) return { action: "refuse", reason: host.refused, detail: host.detail };
	// A generation only a flat record proves has no registration to name it: the endpoint's own answer does.
	const answering = host?.instanceId;
	if (owner === undefined && answering !== undefined && isGenerationId(answering)) {
		if (await askThroughRequest(paths, answering, pid))
			return drained({ pid, processStartTime: undefined }, options.waitMs);
	}
	// SIGUSR1 terminates a process that installed no handler for it, and a host that grants its own handoffs ignores
	// it: only a POSIX host that advertises the legacy drain, and that is the generation being asked, is signalled.
	const answersAsTarget = named === undefined || answering === named;
	if (!host || handoffSupport(host.capabilities) !== "legacy" || !answersAsTarget || process.platform === "win32") {
		return { action: "refuse", reason: "drain_unsupported" };
	}
	const log = owner === undefined ? legacyStderrLog(paths) : paths.stderrLog;
	if ((await signalProven(pid, "SIGUSR1", () => provesHost(record, log))) === "unproven")
		return { action: "refuse", reason: "unknown_owner" };
	return drained(owner ?? { pid, processStartTime: undefined }, options.waitMs);
}

/** Writes the drain request of the generation `instanceId` when its watch names the proven `pid`; false otherwise. */
async function askThroughRequest(paths: HostDaemonPaths, instanceId: string, pid: number): Promise<boolean> {
	const generation = generationPaths(paths, instanceId);
	const watch = await readDrainWatch(generation.drainWatchFile);
	if (watch?.pid !== pid) return false;
	await writeDrainRequest(generation.drainRequestFile, {
		sender: { pid: process.pid, kind: "stop" },
		reason: "operator_drain",
	}).catch((cause: unknown) => {
		// The generation ended and released its directory between the ownership check and this write: it is
		// already drained, and the caller's exit check reports it.
		if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
	});
	if (watch.reportsHeld === true) await waitForHeld(generation.drainHeldFile, pid);
	return true;
}

/** Until the generation reported its holds, or left: a generation that is gone parked every session itself. */
async function waitForHeld(file: string, pid: number): Promise<void> {
	const deadline = Date.now() + HELD_WAIT_MS;
	while ((await readJsonObject(file)) === undefined && processIsLive(pid) && Date.now() < deadline)
		await new Promise((resolve) => setTimeout(resolve, HELD_POLL_MS));
}

async function drained(
	owner: { readonly pid: number; readonly processStartTime: string | undefined; readonly instanceId?: string },
	waitMs: number | undefined,
): Promise<DrainHostResult> {
	const base = {
		action: "drained" as const,
		pid: owner.pid,
		...(owner.instanceId && { instanceId: owner.instanceId }),
	};
	if (waitMs === undefined) return base;
	return { ...base, exited: await waitForExit(owner, waitMs) };
}

async function waitForExit(
	owner: { readonly pid: number; readonly processStartTime: string | undefined },
	waitMs: number,
): Promise<boolean> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		if (await exitedNow(owner)) return true;
		if (Date.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, EXIT_POLL_MS));
	}
}

async function exitedNow(owner: {
	readonly pid: number;
	readonly processStartTime: string | undefined;
	readonly exactStart?: string;
}): Promise<boolean> {
	if (!processIsLive(owner.pid)) return true;
	const exact = matchesExactStart(owner);
	if (exact !== undefined) return !exact;
	if (owner.processStartTime === undefined) return false;
	const identity = { pid: owner.pid, processStartTime: owner.processStartTime };
	return processMatchesPidFile(identity, readProcessStartTime).then(
		(same) => !same,
		(error: unknown) => {
			if (error instanceof ProcessIdentityUnreadableError) return false;
			throw error;
		},
	);
}
