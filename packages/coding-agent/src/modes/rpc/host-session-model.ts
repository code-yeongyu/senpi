import type { EffectStatus } from "./effect-record.ts";
import { HOST_EXIT_OK, HOST_EXIT_REFUSED, type HostOutcome } from "./host-outcome.ts";
import { resolveSessionRef } from "./host-session-ref.ts";
import { validModelApplyId } from "./model-apply-identity.ts";
import type { RpcClient } from "./rpc-client.ts";
import { RpcCommandError } from "./rpc-command-error.ts";

export interface HostModelIdentity {
	readonly effectId?: string;
	readonly settingsRevision?: string;
	readonly receiptOnly?: boolean;
}

interface Model {
	readonly provider: string;
	readonly id: string;
}

function refused(reason: string): HostOutcome {
	return { exitCode: HOST_EXIT_REFUSED, payload: { action: "refuse", reason } };
}

// Never forward a model configuration, error message, account, or provider diagnostic.
function outcome(effect: EffectStatus | undefined, parked: boolean) {
	if (!effect) return { status: "unknown", reason: "not_found" };
	if (effect.state === "done" && effect.disposition === "applied") return { status: "applied" };
	if (effect.state === "failed") {
		const failure = effect.outcome;
		const reason =
			failure?.kind === "refused" && (failure.reason === "interrupted" || failure.reason === "busy")
				? failure.reason
				: (failure?.kind ?? "error");
		return { status: "failed", reason };
	}
	if (parked) return { status: "unknown", reason: "not_settled" };
	const reason =
		effect.disposition === "turn_active" || effect.disposition === "compaction" ? effect.disposition : "applying";
	return { status: "deferred", reason };
}

function target(model: Model | null | undefined): Model | null {
	return model ? { provider: model.provider, id: model.id } : null;
}

/** Opt-in only. A read uses the transcript route, never open_session, attach_session, or set_model. */
export async function hostModelApply(
	client: RpcClient,
	request: HostModelIdentity & { readonly ref: string; readonly model: Model },
	agentDir: string,
): Promise<HostOutcome> {
	const { effectId, settingsRevision, model } = request;
	if (!validModelApplyId(effectId) || !validModelApplyId(settingsRevision)) return refused("invalid_identity");
	try {
		if (!(await client.supportsSessionModelApply())) return refused("update_required");
		const found = await resolveSessionRef(
			{ listSessions: () => client.listSessions({ observe: true }) },
			request.ref,
			agentDir,
		);
		if (found.kind === "unknown" || found.kind === "ambiguous") return refused(`${found.kind}_session`);
		const { sessionId, durableSessionId, sessionPath } = found.kind === "live" ? found.row : found;
		if (!durableSessionId) return refused("session_identity_mismatch");
		let effect: EffectStatus | undefined;
		let replayed = false;
		let active: Model | null = null;
		let pending: Model | null = null;
		if (request.receiptOnly) {
			if (!sessionPath) return refused("receipt_unavailable");
			const result = await client.getEffectStatus(effectId, { sessionPath });
			if (result.found) effect = result.effect;
		} else {
			if (found.kind !== "live" || !sessionId) return refused("session_not_loaded");
			await client.attachSession(sessionId, durableSessionId);
			const answer = await client.applySessionModel({
				provider: model.provider,
				modelId: model.id,
				effectId,
				settingsRevision,
				expectedDurableSessionId: durableSessionId,
			});
			effect = answer.effect;
			replayed = answer.replayed === true;
			const state = await client.getState();
			if (state.sessionId !== durableSessionId) return refused("session_identity_mismatch");
			active = target(state.model);
			pending = target(state.pendingModelSwitch);
		}
		if (effect && (effect.durableSessionId !== durableSessionId || effect.effectId !== effectId))
			return refused("session_identity_mismatch");
		if (
			effect &&
			(effect.kind !== "set_model" ||
				effect.modelRequest?.settingsRevision !== settingsRevision ||
				effect.modelRequest.provider !== model.provider ||
				effect.modelRequest.modelId !== model.id)
		)
			return refused("effect_id_conflict");
		const receipt = { effectId, settingsRevision, ...outcome(effect, found.kind === "parked") };
		return {
			exitCode: receipt.status === "failed" ? HOST_EXIT_REFUSED : HOST_EXIT_OK,
			payload: {
				action: "model",
				sessionId,
				durableSessionId,
				requested: target(model),
				model: active,
				pendingModelSwitch: pending,
				receipt,
				...(replayed ? { replayed: true } : {}),
			},
		};
	} catch (error) {
		if (
			error instanceof RpcCommandError &&
			(error.errorCode === "effect_id_conflict" ||
				error.errorCode === "session_identity_mismatch" ||
				error.errorCode === "update_required")
		)
			return refused(error.errorCode);
		return refused("outcome_unknown");
	}
}
