/**
 * The model commands of a session connection: `set_model`, `set_favorite_models`, `set_scoped_models`, `cycle_model`
 * and `get_available_models`. `set_model { scope: "session" }` switches only the routed session (`setSessionModel`):
 * the default model in the device-wide settings stays, which is what lets a caller granted `drive` send it (rule
 * `set_model@1` in `method-classes.ts`). Without a scope, `set_model` persists the default model as it always has.
 */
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
import { deliverModel, mismatch } from "./model-apply.ts";
import { validModelApplyId } from "./model-apply-identity.ts";
import {
	contextBudgetOutcome,
	modelSwitchErrorOutcome,
	providerUnavailableOutcome,
	unknownModelOutcome,
} from "./effect-outcome-copy.ts";
import {
	RPC_ERROR_CONTEXT_BUDGET,
	RPC_ERROR_INVALID_ARGUMENT,
	RPC_ERROR_MODEL_NOT_FOUND,
	RPC_ERROR_PROVIDER_UNAVAILABLE,
	type RpcCommand,
	type RpcResponse,
} from "./rpc-types.ts";
import { availableModelsData } from "./session-control-actions-data.ts";

type Command<T extends RpcCommand["type"]> = Extract<RpcCommand, { type: T }>;

export type RpcModelCommand = Command<
	"set_model" | "set_favorite_models" | "set_scoped_models" | "cycle_model" | "get_available_models"
>;

function success<T extends RpcCommand["type"]>(id: string | undefined, command: T, data?: unknown): RpcResponse {
	if (data === undefined) {
		return { id, type: "response", command, success: true } as RpcResponse;
	}
	return { id, type: "response", command, success: true, data } as RpcResponse;
}

export async function handleModelCommand(ctx: EffectCommandContext, command: RpcModelCommand): Promise<RpcResponse> {
	const { id } = command;
	switch (command.type) {
		case "set_model":
			return runSetModel(ctx, command);
		case "set_favorite_models":
			ctx.session.setFavoriteModels(command.models);
			return success(id, "set_favorite_models");
		case "set_scoped_models":
			ctx.session.setScopedModels(command.models);
			return success(id, "set_scoped_models");
		case "cycle_model": {
			await ctx.session.modelRuntime.refreshIfCredentialsChanged();
			const result = await ctx.session.cycleModel(command.direction, {
				origin: { source: "rpc", actor: "cycle_model" },
			});
			return success(id, "cycle_model", result ?? null);
		}
		case "get_available_models": {
			const data = await availableModelsData(ctx.session);
			if (command.refresh === true) void ctx.session.modelRuntime.requestModelCatalogRefresh();
			return success(id, "get_available_models", data);
		}
	}
}

function switchModel(
	session: AgentSession,
	scope: Command<"set_model">["scope"],
	model: Parameters<AgentSession["setModel"]>[0],
	origin: Parameters<AgentSession["setModel"]>[1],
	stillAdmitted?: () => boolean,
) {
	return scope === "session"
		? session.setSessionModel(model, origin, undefined, stillAdmitted)
		: session.setModel(model, origin);
}

export async function runSetModel(ctx: EffectCommandContext, command: Command<"set_model">): Promise<RpcResponse> {
	const { effectId, provider, modelId, settingsRevision, expectedDurableSessionId, id } = command;
	if (settingsRevision !== undefined) {
		if (
			command.scope !== "session" ||
			!validModelApplyId(effectId) ||
			!validModelApplyId(settingsRevision) ||
			!expectedDurableSessionId
		)
			return refuse(id, "set_model", "Invalid session model request", RPC_ERROR_INVALID_ARGUMENT, undefined);
		if (ctx.session.sessionId !== expectedDurableSessionId) return mismatch(id);
	}
	const ledger = effectId === undefined ? undefined : EffectLedger.forSession(ctx.session);
	return deliverModel(
		ctx.session,
		ledger,
		command,
		ctx.sessionId,
		({ state, patch }) => (effectId === undefined ? undefined : ledger?.transition(effectId, state, patch)),
		async (delivery) => {
			if (delivery && ctx.session.sessionId !== expectedDurableSessionId) return mismatch(id);
			if (effectId !== undefined && !delivery?.resume) {
				const binding = settingsRevision === undefined ? undefined : { provider, modelId, settingsRevision };
				const begun = await beginEffect(ctx, "set_model", { ...command, effectId }, binding);
				if (!isEffectBegin(begun)) return begun;
				if (delivery && ctx.session.sessionId !== expectedDurableSessionId) return mismatch(id);
				if ("replay" in begun)
					return respond(id, { command: "set_model", data: effectAnswer(begun.replay, ctx.sessionId, true) });
				if (delivery) ledger?.waitingModel?.cancel();
			}
			if (delivery && (ctx.session.isStreaming || ctx.session.isCompacting)) return delivery.defer();
			const registry = ctx.session.modelRegistry;
			let models: ReturnType<typeof registry.getAvailable>;
			try {
				await registry.modelRuntime.refreshIfCatalogStoreChanged();
				await registry.modelRuntime.refreshIfCredentialsChanged();
				if (delivery && !registry.modelRuntime.hasAvailabilitySnapshot()) {
					await registry.modelRuntime.getAvailable();
					if (!delivery.current() || !registry.modelRuntime.hasAvailabilitySnapshot()) return delivery.finish();
				}
				models = await registry.getAvailable();
			} catch (cause) {
				if (delivery) return delivery.finish({ kind: "error" });
				throw cause;
			}
			if (delivery && !delivery.current()) return delivery.finish();
			if (delivery && (ctx.session.isStreaming || ctx.session.isCompacting)) return delivery.defer();
			const model = models.find((m) => m.provider === command.provider && m.id === command.modelId);
			if (!model) {
				if (delivery) return delivery.finish({ kind: "unknown_model" });
				const message = `Model not found: ${command.provider}/${command.modelId}`;
				const failed =
					effectId === undefined
						? undefined
						: ledger?.transition(effectId, "failed", {
								outcome: unknownModelOutcome(command.provider, command.modelId),
							});
				return refuse(
					command.id,
					"set_model",
					message,
					RPC_ERROR_MODEL_NOT_FOUND,
					failed && effectAnswer(failed, ctx.sessionId),
				);
			}
			const origin = { source: "rpc", ...(effectId === undefined ? {} : { effectId }) } as const;
			let systemPromptName: string | undefined;
			try {
				if (delivery) {
					const result = await ctx.session.applyIdleSessionModel(delivery.current, (stillAdmitted) =>
						switchModel(ctx.session, "session", model, origin, stillAdmitted),
					);
					return delivery.finish(result === "selected" ? undefined : { kind: "refused", reason: result });
				}
				systemPromptName = (await switchModel(ctx.session, command.scope, model, origin))?.systemPromptName;
			} catch (cause) {
				if (delivery)
					return delivery.finish({
						kind:
							cause instanceof ModelSwitchAuthError
								? "provider_unavailable"
								: cause instanceof ModelUsabilityBudgetError
									? "context_budget"
									: "error",
					});
				if (effectId === undefined || ledger === undefined) throw cause;
				const budget = cause instanceof ModelUsabilityBudgetError;
				const failed = ledger.transition(effectId, "failed", {
					outcome: budget
						? contextBudgetOutcome(cause.message)
						: cause instanceof ModelSwitchAuthError
							? providerUnavailableOutcome(cause.message)
							: modelSwitchErrorOutcome(cause instanceof Error ? cause.message : String(cause)),
				});
				if (!budget && !(cause instanceof ModelSwitchAuthError)) throw cause;
				return refuse(
					command.id,
					"set_model",
					cause.message,
					budget ? RPC_ERROR_CONTEXT_BUDGET : RPC_ERROR_PROVIDER_UNAVAILABLE,
					effectAnswer(failed, ctx.sessionId),
				);
			}
			// `done` was written by the ledger when `model_changed` carried this id; a switch held for compaction
			// stays `accepted` until it lands.
			const status = effectId === undefined ? undefined : ledger?.status(effectId);
			return respond(command.id, {
				command: "set_model",
				data: {
					...model,
					...(effectId === undefined || systemPromptName !== undefined ? { systemPromptName } : {}),
					...(status === undefined ? {} : effectAnswer(status, ctx.sessionId)),
				},
			});
		},
	);
}
