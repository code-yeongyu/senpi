/**
 * `host stop --all`: every live generation of one endpoint, not only the one the pointer names (senpi#8511).
 *
 * After a handoff under load a predecessor can outlive its drain beside the successor, holding gigabytes of sessions
 * no client reaches. A plain stop proves and signals the pointer's generation, so on the incident host it stopped the
 * fresh successor and left the predecessor running. This stop reads every generation record, proves each one the same
 * way a plain stop proves its owner (`host-signal-proof.ts`), and signals each proven one. A record
 * nobody can prove is never signalled (I1); it is reported as `unproven` so the operator sees what is left.
 */
import { processStartTimeMs } from "../../utils/process-identity.ts";
import { observeProcess } from "./host-child-identity.ts";
import { socketSilence } from "./host-gc-evidence.ts";
import { generationPaths, type HostDaemonPaths, sameEndpoint } from "./host-daemon-paths.ts";
import {
	provenOwner,
	readGenerationRegistration,
	readHostRegistration,
	releaseGeneration,
} from "./host-daemon-registration.ts";
import type { StopDiagnostics } from "./host-stop-diagnostics.ts";
import { type HostGenerationRow, readGenerationRows } from "./host-generations.ts";
import { provesHost } from "./host-signal-proof.ts";
import { hostChildAlive } from "./host-stalled-evidence.ts";
import { announceStopIntent } from "./host-stop-intent.ts";
import { stopProven } from "./host-stop-proven.ts";

export interface StoppedGeneration {
	readonly instanceId: string;
	readonly pid: number;
	/** The generation the pointer named: the one serving the public socket when the stop began. */
	readonly current: boolean;
}

export interface StopAllResult {
	readonly action: "stopped_all";
	/** Every generation that was signalled, oldest first. */
	readonly stopped: readonly StoppedGeneration[];
	/** Live generations whose identity could not be proven: left running, never signalled. */
	readonly unproven: readonly { readonly instanceId: string; readonly pid: number }[];
	/** Present when the system let this process neither signal nor ask these generations: left running (senpi#8595). */
	readonly denied?: readonly { readonly instanceId: string; readonly pid: number }[];
}

/**
 * The occupancy gate of an unforced `stop --all`: every target generation must be PROVEN empty, or the stop refuses.
 *
 * A published claim proves a generation occupied (`sessions_live`). Nothing proves one empty except the current
 * generation answering a count of zero through the public socket: claims are best-effort (an open proceeds when its
 * publication fails, and an unreadable `reservations/` reads as no claims), and a superseded generation cannot be
 * asked at all. So a superseded generation, or a current one that does not answer, is `sessions_unknown` - never
 * empty (review of senpi#8512). Only `force` stops what cannot be proven empty.
 */
export function allGenerationsOccupancy(
	rows: readonly Pick<HostGenerationRow, "current" | "sessions">[],
	currentAnswered: boolean,
	currentSessions: number | undefined,
): "sessions_live" | "sessions_unknown" | undefined {
	if (rows.some((row) => row.sessions > 0) || (currentSessions ?? 0) > 0) return "sessions_live";
	if (rows.some((row) => !row.current)) return "sessions_unknown";
	if (!currentAnswered || currentSessions === undefined) return rows.length === 0 ? undefined : "sessions_unknown";
	return undefined;
}

/** This is stricter than GC: even an unrelated live process at the recorded
 * pid prevents a no-op. Every row, not just the pointer's, needs a usable start
 * guard and a recorded child that is gone: with no child record nobody has looked
 * at the child, and on macOS a full queue refuses a connection as well. */
async function endedAtRefusedSocket(
	paths: HostDaemonPaths,
	rows: readonly HostGenerationRow[],
	diagnostics: StopDiagnostics,
): Promise<boolean> {
	if (rows.length === 0 || paths.socket.startsWith("\0")) return false;
	for (const row of rows) {
		const registered = await readGenerationRegistration(paths, row.instanceId, diagnostics.onRegistration);
		if (!registered || registered.record.pid !== row.pid) return false;
		const start = registered.record.processStartTime;
		if (start === null) {
			diagnostics.onRegistration("start_missing");
			return false;
		}
		if ((processStartTimeMs(start) ?? 0) <= 0) {
			diagnostics.onRegistration("start_unreadable");
			return false;
		}
		if (registered.socket !== undefined && !sameEndpoint(registered.socket, paths.socket)) {
			diagnostics.onRegistration("mismatch");
			return false;
		}
		if ((await observeProcess(row.pid)).kind !== "gone") return false;
		if ((await hostChildAlive(generationPaths(paths, row.instanceId))) !== false) return false;
	}
	// A refused regular file, an incoming listener, or any other failure is not
	// evidence of a stale socket. Never unlink: the next ensure owns the bind.
	return (await socketSilence(paths.socket)) === "socket_refused";
}

/**
 * Signals every proven live generation of this endpoint. The caller holds the ensure lock and has already refused an
 * occupied endpoint (every generation, not only the current one) unless forced.
 */
export async function stopAllGenerations(
	paths: HostDaemonPaths,
	socket: string,
	options: {
		readonly immediate?: boolean;
		readonly diagnostics?: StopDiagnostics;
	} = {},
): Promise<StopAllResult> {
	const stopped: StoppedGeneration[] = [];
	const unproven: { instanceId: string; pid: number }[] = [];
	const denied: { instanceId: string; pid: number }[] = [];
	const { diagnostics } = options;
	const report = diagnostics?.onRegistration;
	const generations = await readGenerationRows(paths, { report, includeDead: diagnostics?.connectionRefused });
	const rows = generations.filter((row) => row.alive);
	if (rows.length === 0 && report) {
		if (diagnostics?.connectionRefused && (await endedAtRefusedSocket(paths, generations, diagnostics))) {
			report("process_gone");
			diagnostics.confirmedLeftover();
		}
		// No live row. Explain the pointer, but never add a signal target from it.
		await provenOwner(await readHostRegistration(paths, report), socket, report);
	}
	for (const row of rows) {
		const owner = await provenOwner(await readGenerationRegistration(paths, row.instanceId, report), socket, report);
		const prove = async () => owner !== undefined && provesHost(owner, paths.stderrLog);
		if (diagnostics?.pipeSecretMissing || owner === undefined || !(await prove())) {
			unproven.push({ instanceId: row.instanceId, pid: row.pid });
			continue;
		}
		const generation = generationPaths(paths, owner.instanceId);
		const retract = await announceStopIntent(generation, {
			sender: { pid: process.pid, kind: "stop" },
			targetPid: owner.pid,
			reason: "operator_stop_all",
			signal: "SIGTERM",
			at: new Date().toISOString(),
			...(options.immediate === true ? { immediate: true } : {}),
		});
		// As for a single stop: only a generation that was already gone has its records released here.
		const outcome = await stopProven(generation, owner.pid, "operator_stop_all", prove);
		if (outcome === "unproven" || outcome === "denied") {
			await retract();
			(outcome === "denied" ? denied : unproven).push({ instanceId: row.instanceId, pid: row.pid });
			continue;
		}
		if (outcome === "gone") await releaseGeneration(paths, { instanceId: owner.instanceId, pid: owner.pid });
		stopped.push({ instanceId: owner.instanceId, pid: owner.pid, current: row.current });
	}
	return { action: "stopped_all", stopped, unproven, ...(denied.length > 0 && { denied }) };
}
