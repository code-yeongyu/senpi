import type { AgentSession } from "../../core/agent-session.ts";
import { effectAnswer, refuse, respond } from "./effect-answers.ts";
import type { EffectLedger } from "./effect-ledger.ts";
import { EFFECT_OUTCOMES } from "./effect-outcome-copy.ts";
import type { EffectOutcome, EffectStatus } from "./effect-record.ts";
import { RPC_ERROR_SESSION_IDENTITY_MISMATCH, type RpcResponse } from "./rpc-types.ts";

export function mismatch(id?: string): RpcResponse {
	return refuse(id, "set_model", "Session identity changed", RPC_ERROR_SESSION_IDENTITY_MISMATCH, undefined);
}

type ReceiptUpdate =
	| { state: "accepted"; patch: { disposition: "turn_active" | "compaction" } }
	| { state: "failed"; patch: { outcome: EffectOutcome } };

interface Delivery {
	readonly resume: boolean;
	current(): boolean;
	defer(): RpcResponse;
	finish(outcome?: EffectOutcome): RpcResponse;
}

/** A deferred request resumes the same selection, not a second admission or a replay. */
export function deliverModel(
	session: AgentSession,
	ledger: EffectLedger | undefined,
	request: {
		id?: string;
		effectId?: string;
		expectedDurableSessionId?: string;
		provider: string;
		modelId: string;
	},
	sessionId: string | undefined,
	record: (update: ReceiptUpdate) => EffectStatus | undefined,
	select: (delivery?: Delivery) => Promise<RpcResponse>,
): Promise<RpcResponse> {
	const { id, effectId, expectedDurableSessionId } = request;
	if (!expectedDurableSessionId || !ledger || !effectId) return select();
	const current = () =>
		session.sessionId === expectedDurableSessionId && ledger.status(effectId)?.state === "accepted";
	const reply = (status?: EffectStatus) =>
		status && session.sessionId === expectedDurableSessionId
			? respond(id, { command: "set_model", data: effectAnswer(status, sessionId) })
			: mismatch(id);

	const deliver = (resume: boolean): Promise<RpcResponse> => {
		return select({
			resume,
			current,
			defer() {
				waitForIdle(
					session,
					ledger,
					{ provider: request.provider, id: request.modelId },
					current,
					(outcome) => {
						record({ state: "failed", patch: { outcome } });
					},
					() => deliver(true),
				);
				return reply(record({ state: "accepted", patch: { disposition: "turn_active" } }));
			},
			finish(outcome) {
				// Only model_changed proves application. Never overwrite a settled receipt.
				if (!current()) return reply(ledger.status(effectId));
				if (!outcome && session.pendingModelSwitch?.origin.effectId === effectId)
					return reply(record({ state: "accepted", patch: { disposition: "compaction" } }));
				return reply(record({ state: "failed", patch: { outcome: outcome ?? { kind: "error" } } }));
			},
		});
	};
	return ledger.orderModel(() => deliver(false));
}

function waitForIdle(
	session: AgentSession,
	ledger: EffectLedger,
	target: { readonly provider: string; readonly id: string },
	current: () => boolean,
	cancel: (outcome: EffectOutcome) => void,
	resume: () => Promise<RpcResponse>,
): void {
	const clear = () => {
		unsubscribe();
		removeDispose();
		if (ledger.waitingModel === waiting) ledger.waitingModel = undefined;
	};
	const supersede = () => {
		clear();
		if (current()) cancel(EFFECT_OUTCOMES.setModelSuperseded);
	};
	const waiting = { target, cancel: supersede };
	const removeDispose = session.onDispose(clear);
	const wake = () => {
		void ledger.orderModel(async () => {
			if (ledger.waitingModel !== waiting) return;
			clear();
			if (current()) await resume();
		});
	};
	// Compaction settling without an active streaming turn does not emit agent_idle (senpi#3931).
	// Waiting on session work means a set_model deferred during compaction applies once compaction
	// AND any continuation holding _sessionWorkBarrier settle (preserving applyIdleSessionModel's
	// busy-while-hasSessionWork contract from senpi#8771).
	const wakeAfterSessionWork = () => {
		void session.waitForSessionWork().then(
			() => {
				if (ledger.waitingModel === waiting) wake();
			},
			() => {
				if (ledger.waitingModel !== waiting) return;
				clear();
				if (current()) cancel({ kind: "error" });
			},
		);
	};
	const unsubscribe = session.subscribe((event) => {
		// A compaction pauses the run it goes on with; nobody stopped the turn this selection waits for (senpi#9649).
		if (event.type === "agent_end" && session.currentAbortSource === "system" && session.isCompacting) {
			wakeAfterSessionWork();
		} else if (
			event.type === "session_abort" ||
			(event.type === "agent_end" && (event.aborted || session.currentAbortSource !== undefined))
		) {
			clear();
			if (current()) cancel({ kind: "refused", reason: "interrupted" });
		} else if (event.type === "model_changed" || event.type === "model_change_pending") {
			supersede();
		} else if (event.type === "agent_idle") {
			wake();
		}
	});
	ledger.waitingModel = waiting;
	if (!session.isStreaming && session.isCompacting) wakeAfterSessionWork();
}
