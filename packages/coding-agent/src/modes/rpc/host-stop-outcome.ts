import { RegistrationReadError } from "./host-daemon-state.ts";
import { StopDiagnostics } from "./host-stop-diagnostics.ts";
import { isIdentityRefusal, probeOrIdentityRefusal } from "./host-identity-refusal.ts";
import { HOST_EXIT_OK, HOST_EXIT_REFUSED, HOST_PROBE_TIMEOUT_MS, type HostOutcome, refusal } from "./host-outcome.ts";
import { probeProtocolInfo } from "./host-probe.ts";
import type { HostRequest, HostTarget } from "./host-runner.ts";
import { readSessionCounts } from "./host-status.ts";
import { SIGNAL_DENIED_DETAIL } from "./host-stop-proven.ts";
import { occupancyRefusal, staleStopGeneration, stopAllHosts, stopHost } from "./host-stop.ts";

/**
 * `stop --all` (senpi#8511): every proven generation is signalled and named. A generation left running because its
 * identity could not be proven makes the answer a refusal, so a caller never reads "done" while one is still alive.
 */
async function stopAllOutcome(
	request: Extract<HostRequest, { action: "stop" }>,
	diagnostics: StopDiagnostics,
): Promise<HostOutcome> {
	const { target, force, immediate } = request;
	const result = await stopAllHosts({ ...target, force, diagnostics, ...(immediate === true && { immediate }) });
	if (result.action === "refuse")
		return refusal("refuse", undefined, { reason: result.reason, socket: target.socket });
	const payload = { ...result, socket: target.socket };
	if (result.denied !== undefined)
		return refusal("refuse", undefined, {
			...payload,
			action: "refuse",
			reason: "signal_denied",
			detail: SIGNAL_DENIED_DETAIL,
		});
	if (result.unproven.length === 0) {
		if (result.stopped.length > 0) return { exitCode: HOST_EXIT_OK, payload };
		const empty = diagnostics.emptyStop();
		if (empty !== undefined) return { exitCode: HOST_EXIT_OK, payload: { ...payload, ...empty } };
	}
	// A registration list is not a receipt. Keep the ledger, not the success action.
	return refusal("refuse", undefined, { ...payload, action: "refuse", reason: "unknown_owner", sessions: null });
}

/** A host the runner's own reads could not prove: a typed refusal, never a host_error. */
export function identityRefusal(
	target: HostTarget,
	refused: { readonly refused: string; readonly detail: string },
): HostOutcome {
	return refusal("refuse", undefined, { reason: refused.refused, socket: target.socket, detail: refused.detail });
}

export async function stopOutcome(request: Extract<HostRequest, { action: "stop" }>): Promise<HostOutcome> {
	const diagnostics = new StopDiagnostics();
	try {
		const outcome = await performStop(request, diagnostics);
		if (outcome.exitCode !== HOST_EXIT_REFUSED) return outcome;
		// A conditional drain has no client census. Keep the host's exact
		// decision for Desktop (#6819); only a failed owner check needs context.
		if (request.ifIdle === true && outcome.payload.reason !== "unknown_owner") return outcome;
		return diagnostics.explain(outcome);
	} catch (error) {
		if (!(error instanceof RegistrationReadError)) throw error;
		return diagnostics.explain(
			refusal("refuse", undefined, { reason: "unknown_owner", socket: request.target.socket, sessions: null }),
		);
	}
}

/**
 * A hard stop ends every session the daemon holds, including the ones other clients are attached to,
 * so it is gated on the host's own count and refuses with those counts rather than a bare "busy".
 * A DRAIN ends no work - the host stops accepting and leaves when it is empty - so it is never gated.
 * Conditional drains have no client census: only the child can decide and close admission atomically.
 */
async function performStop(
	request: Extract<HostRequest, { action: "stop" }>,
	diagnostics: StopDiagnostics,
): Promise<HostOutcome> {
	const { target, drain, force, immediate, instanceId, waitMs } = request;
	if (request.ifIdle === true) {
		const result = await stopHost({ ...target, drain, instanceId, waitMs, ifIdle: true, diagnostics });
		return { exitCode: result.action === "refuse" ? HOST_EXIT_REFUSED : HOST_EXIT_OK, payload: { ...result } };
	}
	if (request.all === true) return stopAllOutcome(request, diagnostics);
	if (request.expectedGeneration !== undefined) {
		const stale = await staleStopGeneration(target.socket, target.agentDir, request.expectedGeneration, diagnostics);
		if (stale !== undefined) return refusal("refuse", undefined, { reason: stale.reason, socket: target.socket });
	}
	// The runner's own reads prove the host first: one that cannot be proven is a typed refusal, never a host_error.
	const host = await probeOrIdentityRefusal(() =>
		probeProtocolInfo(target.socket, HOST_PROBE_TIMEOUT_MS, diagnostics),
	);
	if (isIdentityRefusal(host)) return identityRefusal(target, host);
	// `null` when the host did not answer its count: unknown, never an empty host (senpi#7132).
	const listing = await probeOrIdentityRefusal(() => readSessionCounts(target.socket, true));
	if (isIdentityRefusal(listing)) return identityRefusal(target, listing);
	const sessions = listing ?? null;
	const occupancy = sessions === null ? undefined : sessions.foreign_attached + sessions.foreign_retained;
	const occupied = occupancyRefusal(drain || force, host !== undefined, occupancy);
	if (occupied !== undefined) {
		return refusal("refuse", host, { reason: occupied.reason, socket: target.socket, sessions });
	}
	const result = await stopHost({
		diagnostics,
		socket: target.socket,
		agentDir: target.agentDir,
		drain,
		force,
		...(immediate === true && { immediate }),
		...(request.expectedGeneration !== undefined && { expectedGeneration: request.expectedGeneration }),
		...(instanceId !== undefined && { instanceId }),
		...(waitMs !== undefined && { waitMs }),
	});
	if (result.action === "refuse") {
		return refusal("refuse", host, {
			reason: result.reason,
			socket: target.socket,
			sessions,
			...("detail" in result && result.detail !== undefined && { detail: result.detail }),
		});
	}
	return {
		exitCode: HOST_EXIT_OK,
		payload: {
			action: result.action,
			socket: target.socket,
			pid: result.pid,
			...("instanceId" in result && result.instanceId !== undefined && { instanceId: result.instanceId }),
			...("exited" in result && result.exited !== undefined && { exited: result.exited }),
			sessions,
		},
	};
}
