import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type AnthropicPromptCacheRequest,
	type Api,
	type Model,
	resolvePromptCacheTtlSeconds,
	warmPromptCache,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "../../types.ts";
import { subscribeProviderAccountEvents } from "../anthropic-subscription/account-events.ts";
import {
	IDLE_CACHE_STATE_EVENT,
	IDLE_COMPACTION_MIN_TOKENS,
	IDLE_PRECOMPACT_EVENT,
	idleCacheTtl,
	type IdleCacheState,
	type IdlePrecompactRequest,
	usesIdleCacheWarming,
} from "./policy.ts";
import { recordCallUsage } from "../compaction/summary-usage.ts";
import { cacheWrite1h, createSessionPrewarm, type WarmPromptCacheFn, warmUsage } from "./session-prewarm.ts";

const CACHE_KEEPALIVE_ENTRY_TYPE = "cache-keepalive";
export const CACHE_WARM_PING_EVENT = "cache_warm_ping";

const GOAL_TIMER_EVENT = "goal_continuation_timer_state";
const REQUEST_TIMEOUT_MS = 25_000;

type CacheKeepAliveEntryData =
	| { readonly phase: "started" }
	| {
			readonly phase: "ping";
			readonly iteration: number;
			readonly cacheRead: number;
			readonly cacheWrite: number;
	  }
	| { readonly phase: "stopped"; readonly iterations: number; readonly stopReason: string };

export function createCacheKeepAliveExtension(
	dependencies: {
		readonly warmPromptCache?: WarmPromptCacheFn;
		readonly isPromptCachePrewarmModel?: (model: Model<Api>) => boolean;
	} = {},
): ExtensionFactory {
	const warm = dependencies.warmPromptCache ?? warmPromptCache;
	return (pi: ExtensionAPI) => {
		const prewarm = createSessionPrewarm(pi, { warm, isPrewarmModel: dependencies.isPromptCachePrewarmModel });
		let sessionId: string | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let controller: AbortController | undefined;
		let unsubscribeActivity: (() => void) | undefined;
		let unsubscribeAccounts: (() => void) | undefined;
		let unsubscribeRevision: (() => void) | undefined;
		let stretchOpen = false;
		let parked = false;
		let goalArmed = false;
		let attempts = 0;
		let maxConsecutive = 0;
		let lastCacheTouchMs = 0;
		let promptTokens = 0;
		let longCacheConfirmed = false;
		let revision = 0;
		let pingModel: Model<Api> | undefined;
		let turnPrefix: AnthropicPromptCacheRequest | undefined;

		function append(data: CacheKeepAliveEntryData): void {
			pi.appendEntry(CACHE_KEEPALIVE_ENTRY_TYPE, data);
		}

		function stop(reason: string, fallback = false): void {
			const wasOpen = stretchOpen;
			stretchOpen = false;
			turnPrefix = undefined;
			unsubscribeRevision?.();
			unsubscribeRevision = undefined;
			if (timer !== undefined) clearTimeout(timer);
			timer = undefined;
			controller?.abort();
			controller = undefined;
			if (!wasOpen) return;
			append({ phase: "stopped", iterations: attempts, stopReason: reason });
			if (fallback) publishState("fallback");
		}

		function publishState(state: IdleCacheState["state"]): void {
			pi.events?.emit(IDLE_CACHE_STATE_EVENT, { state, revision } satisfies IdleCacheState);
		}

		function currentStretch(current: ExtensionContext): boolean {
			return (
				stretchOpen &&
				!parked &&
				!goalArmed &&
				usesIdleCacheWarming(current) &&
				current.model === pingModel &&
				current.getMessageRevision() === revision &&
				current.isIdle() &&
				!current.hasPendingMessages()
			);
		}

		function arm(current: ExtensionContext, model: Model<Api>): void {
			if (!currentStretch(current)) return stop("idle-ended");
			const settings = current.getPromptCacheKeepAliveSettings?.();
			const safeWait = current.getPromptCacheSafeWaitSeconds?.();
			const modelTtl = resolvePromptCacheTtlSeconds(model);
			const ttl = idleCacheTtl(model, longCacheConfirmed);
			if (
				!settings ||
				safeWait === undefined ||
				modelTtl === undefined ||
				ttl === undefined ||
				!Number.isFinite(safeWait) ||
				!Number.isFinite(settings.marginSeconds)
			)
				return stop("no-cache-window", true);
			const interval = (safeWait - (modelTtl - ttl) - Math.max(0, settings.marginSeconds)) * 1000;
			const elapsed = Date.now() - lastCacheTouchMs;
			if (interval <= 0 || elapsed >= ttl * 1000) return stop("cache-expired", true);
			timer = setTimeout(
				() => {
					timer = undefined;
					void ping(current, model).catch(() => {});
				},
				Math.max(0, interval - elapsed),
			);
			timer.unref?.();
		}

		async function ping(current: ExtensionContext, model: Model<Api>): Promise<void> {
			if (!currentStretch(current)) return stop("idle-ended");
			const prefix = turnPrefix;
			if (!prefix) return stop("prefix-unavailable", true);
			const request = new AbortController();
			controller = request;
			const signal = request.signal;
			let summaryOffered = false;
			try {
				const ttl = idleCacheTtl(model, longCacheConfirmed);
				if (ttl === undefined || Date.now() - lastCacheTouchMs >= ttl * 1000) return stop("cache-expired", true);
				attempts++;
				const requestStartedAt = Date.now();
				const result = await prefix.warm(signal, REQUEST_TIMEOUT_MS);
				// Billed as soon as it answered, also when the person came back meanwhile.
				recordCallUsage(current, "cache_warm", model, warmUsage(model, result));
				if (signal.aborted) return;
				append({
					phase: "ping",
					iteration: attempts,
					cacheRead: result.usage.cacheRead,
					cacheWrite: result.usage.cacheWrite,
				});
				const cachedTokens = result.usage.cacheRead + result.usage.cacheWrite;
				pi.events?.emit(CACHE_WARM_PING_EVENT, {
					iteration: attempts,
					cachedTokens,
					ttlSeconds: ttl,
				});
				if (signal.aborted) return;
				if (!currentStretch(current)) return stop("idle-ended");
				// A hit on just the system/tools prefix can still rewrite nearly the whole conversation.
				const total = cachedTokens + result.usage.input;
				if (result.usage.cacheRead <= 0 || result.usage.cacheRead < Math.max(promptTokens, total) / 2) {
					return stop("cache-miss", true);
				}
				if (result.usage.cacheWrite > 0) {
					longCacheConfirmed = cacheWrite1h(result.usageRaw) >= result.usage.cacheWrite;
				}
				promptTokens = Math.max(promptTokens, total);
				lastCacheTouchMs = requestStartedAt;
				if (attempts < maxConsecutive) {
					controller = undefined;
					return arm(current, model);
				}

				const usage = current.getContextUsage();
				const tokens = usage?.tokens ?? 0;
				if (
					tokens < IDLE_COMPACTION_MIN_TOKENS ||
					!current.getCompactionSettings().enabled ||
					current.getCompactionSettings().idleCompactionEnabled === false
				)
					return stop("max-requests", tokens < IDLE_COMPACTION_MIN_TOKENS);
				summaryOffered = true;
				pi.events?.emit(IDLE_PRECOMPACT_EVENT, {
					revision,
					signal,
					prefix,
					warmupCount: attempts,
					onDone: (outcome) => {
						if (controller === request)
							stop(outcome === "applied" ? "compacted" : "summary-unavailable", outcome === "skipped");
					},
				} satisfies IdlePrecompactRequest);
			} catch {
				if (!signal.aborted) stop("provider-error", !summaryOffered);
			}
		}

		pi.events?.on(GOAL_TIMER_EVENT, (event) => {
			goalArmed = (event as { armed?: boolean })?.armed === true;
			if (goalArmed) stop("goal-timer-armed");
		});
		pi.on("session_start", (event, nextCtx) => {
			if (event.sizesOnly) return;
			const nextSessionId = nextCtx.sessionManager.getSessionId();
			const sameSession = sessionId === nextSessionId;
			stop("session-restart");
			if (!sameSession) {
				longCacheConfirmed = false;
				pingModel = undefined;
			}
			sessionId = nextSessionId;
			prewarm.start(nextCtx);
			unsubscribeAccounts?.();
			unsubscribeAccounts = subscribeProviderAccountEvents((event) => {
				if (event.provider !== pingModel?.provider || event.type === "sign_in_ending") return;
				longCacheConfirmed = false;
				stop("accounts-changed");
			});
			unsubscribeActivity?.();
			unsubscribeActivity = nextCtx.onUserActivity?.((kind) => {
				stop(kind === "draft" ? "draft-input" : "user-input");
			});
		});

		pi.on("agent_end", (event, nextCtx) => {
			if (event.willRetry) return;
			const prefix = nextCtx.takeIdlePromptCacheRequest?.();
			const settings = nextCtx.getPromptCacheKeepAliveSettings?.();
			if (event.aborted || !settings || !usesIdleCacheWarming(nextCtx)) return;
			const assistant = lastAssistant(event.messages);
			const usage = assistant?.usage;
			const model = nextCtx.model;
			if (!model || !prefix || !usage || usage.cacheRead + usage.cacheWrite <= 0) return;
			if (model !== pingModel) longCacheConfirmed = false;
			if (usage.cacheWrite > 0) longCacheConfirmed = (usage.cacheWrite1h ?? 0) >= usage.cacheWrite;
			promptTokens = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
			pingModel = model;
			lastCacheTouchMs = Math.min(assistant?.timestamp ?? Date.now(), Date.now());
			revision = nextCtx.getMessageRevision();
			attempts = 0;
			maxConsecutive = settings.maxConsecutive;
			stretchOpen = !parked && !goalArmed;
			if (!stretchOpen) return;
			turnPrefix = prefix;
			publishState("warming");
			const revisionSignal = nextCtx.getIdleWorkSignal?.();
			if (revisionSignal) {
				const invalidate = () => stop("context-changed");
				revisionSignal.addEventListener("abort", invalidate, { once: true });
				unsubscribeRevision = () => revisionSignal.removeEventListener("abort", invalidate);
			}
			append({ phase: "started" });
			if (nextCtx.isIdle()) arm(nextCtx, model);
		});
		pi.on("agent_settled", (_event, nextCtx) => {
			if (stretchOpen && timer === undefined && controller === undefined && pingModel) {
				arm(nextCtx, pingModel);
			}
		});
		pi.on("model_select", () => stop("model-changed"));
		pi.on("session_parked", () => {
			parked = true;
			stop("session-parked");
		});
		pi.on("session_resumed", () => {
			parked = false;
		});
		pi.on("agent_start", () => stop("agent-busy"));
		pi.on("input", () => stop("user-input"));
		pi.on("message_end", (event) => {
			if (stretchOpen && event.message.role !== "assistant") stop("context-changed");
		});
		pi.on("session_before_compact", () => stop("compaction"));
		pi.on("session_compact", () => stop("compacted"));
		pi.on("session_abort", () => stop("session-abort"));
		pi.on("session_stop", () => stop("session-stop"));
		pi.on("session_shutdown", () => {
			stop("session-dispose");
			unsubscribeActivity?.();
			unsubscribeAccounts?.();
			prewarm.cancel();
			sessionId = undefined;
		});
	};
}

function lastAssistant(messages: readonly AgentMessage[]) {
	const last = messages.findLast((message) => message.role === "assistant");
	return last?.role === "assistant" && last.stopReason === "stop" ? last : undefined;
}

export default createCacheKeepAliveExtension();
