import type { AgentSession } from "../../core/agent-session.ts";
import { ModelUsabilityBudgetError } from "../../core/extensions/builtin/compaction/model-usability-budget.ts";
import { ModelSwitchAuthError } from "../../core/model-switch-auth-error.ts";
import {
	beginEffect,
	type EffectCommandContext,
	effectAnswer,
	isEffectBegin,
	refuse,
	respond,
} from "./effect-answers.ts";
import { EffectLedger } from "./effect-ledger.ts";
import { EFFECT_OUTCOMES } from "./effect-outcome-copy.ts";
import type { EffectStatus } from "./effect-record.ts";
import { validModelApplyId } from "./model-apply-identity.ts";
import {
	RPC_ERROR_INVALID_ARGUMENT,
	RPC_ERROR_SESSION_IDENTITY_MISMATCH,
	type RpcCommand,
	type RpcResponse,
} from "./rpc-types.ts";

type Selection = Extract<RpcCommand, { type: "set_model" }>;
type Request = Selection & { effectId: string; settingsRevision: string; expectedDurableSessionId: string };

export async function applyModelRequest(ctx: EffectCommandContext, command: Selection): Promise<RpcResponse> {
	const { effectId, settingsRevision, expectedDurableSessionId, scope, id } = command;
	if (
		scope !== "session" ||
		!validModelApplyId(effectId) ||
		!validModelApplyId(settingsRevision) ||
		!expectedDurableSessionId
	) {
		return refuse(id, "set_model", "Invalid session model request", RPC_ERROR_INVALID_ARGUMENT, undefined);
	}
	const request = { ...command, effectId, settingsRevision, expectedDurableSessionId };
	if (ctx.session.sessionId !== expectedDurableSessionId) return mismatch(id);
	return EffectLedger.forSession(ctx.session).orderModel(() => admit(ctx, request));
}

function mismatch(id?: string): RpcResponse {
	return refuse(id, "set_model", "Session identity changed", RPC_ERROR_SESSION_IDENTITY_MISMATCH, undefined);
}

async function admit(ctx: EffectCommandContext, request: Request): Promise<RpcResponse> {
	const { session } = ctx;
	const { id, provider, modelId, settingsRevision, expectedDurableSessionId } = request;
	if (session.sessionId !== expectedDurableSessionId) return mismatch(id);
	const ledger = EffectLedger.forSession(session);
	const begun = await beginEffect(ctx, "set_model", request, { provider, modelId, settingsRevision });
	if (!isEffectBegin(begun)) return begun;
	if (session.sessionId !== expectedDurableSessionId) return mismatch(id);
	const replay = "replay" in begun;
	if (!replay) ledger.waitingModel?.();
	const status = replay ? begun.replay : await select(session, ledger, request);
	if (!status || session.sessionId !== expectedDurableSessionId) return mismatch(id);
	return respond(id, { command: "set_model", data: effectAnswer(status, ctx.sessionId, replay) });
}

function interrupted(ledger: EffectLedger, effectId: string): EffectStatus {
	return ledger.transition(effectId, "failed", { outcome: { kind: "refused", reason: "interrupted" } });
}

function defer(session: AgentSession, ledger: EffectLedger, request: Request): EffectStatus {
	const { effectId, expectedDurableSessionId } = request;
	const current = () =>
		session.sessionId === expectedDurableSessionId && ledger.status(effectId)?.state === "accepted";
	const clear = () => {
		unsubscribe();
		removeDispose();
		if (ledger.waitingModel === supersede) ledger.waitingModel = undefined;
	};
	const supersede = () => {
		clear();
		if (current()) ledger.transition(effectId, "failed", { outcome: EFFECT_OUTCOMES.setModelSuperseded });
	};
	const removeDispose = session.onDispose(clear);
	const unsubscribe = session.subscribe((event) => {
		if (
			event.type === "session_abort" ||
			(event.type === "agent_end" && (event.aborted || session.currentAbortSource !== undefined))
		) {
			clear();
			if (current()) interrupted(ledger, effectId);
		} else if (event.type === "model_changed" || event.type === "model_change_pending") {
			// A later manual pick on another surface also displaces the queued selection.
			supersede();
		} else if (event.type === "agent_idle") {
			void ledger.orderModel(async () => {
				if (ledger.waitingModel !== supersede) return;
				clear();
				if (current()) await select(session, ledger, request);
			});
		}
	});
	ledger.waitingModel = supersede;
	return ledger.transition(effectId, "accepted", { disposition: "turn_active" });
}

async function select(
	session: AgentSession,
	ledger: EffectLedger,
	request: Request,
): Promise<EffectStatus | undefined> {
	const { effectId, expectedDurableSessionId } = request;
	const current = () =>
		session.sessionId === expectedDurableSessionId && ledger.status(effectId)?.state === "accepted";
	if (session.isStreaming) return defer(session, ledger, request);
	try {
		const models = session.modelRegistry.getAvailable();
		if (!current()) return ledger.status(effectId);
		if (session.isStreaming) return defer(session, ledger, request);
		const model = models.find((m) => m.provider === request.provider && m.id === request.modelId);
		if (!model) return ledger.transition(effectId, "failed", { outcome: { kind: "unknown_model" } });
		const result = await session.applyIdleSessionModel(model, effectId, current);
		if (!current()) return ledger.status(effectId);
		if (result === "interrupted") return interrupted(ledger, effectId);
		if (result === "busy")
			return ledger.transition(effectId, "failed", { outcome: { kind: "refused", reason: "busy" } });
		// Only model_changed proves application. A held switch settles later through the same ledger.
		if (session.pendingModelSwitch?.origin.effectId === effectId)
			return ledger.transition(effectId, "accepted", { disposition: "compaction" });
		return ledger.transition(effectId, "failed", { outcome: { kind: "error" } });
	} catch (error) {
		if (!current()) return ledger.status(effectId);
		const kind =
			error instanceof ModelSwitchAuthError
				? "provider_unavailable"
				: error instanceof ModelUsabilityBudgetError
					? "context_budget"
					: "error";
		return ledger.transition(effectId, "failed", { outcome: { kind } });
	}
}
