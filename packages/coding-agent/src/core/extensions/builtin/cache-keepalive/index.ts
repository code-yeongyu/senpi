import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type Api,
	costCardAt,
	type Model,
	resolvePromptCacheTtlSeconds,
	type WarmPromptCacheUsage,
	warmPromptCache,
} from "@earendil-works/pi-ai";
import { convertToLlm, filterContextExcludedMessages } from "../../../messages.ts";
import { foldAtLoad, type LoadReducer } from "../../../session-history-reduce.ts";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "../../types.ts";
import { subscribeProviderAccountEvents } from "../anthropic-subscription/account-events.ts";
import {
	backgroundRequestCost,
	IDLE_COMPACTION_MIN_TOKENS,
	IDLE_PRECOMPACT_EVENT,
	IDLE_SUMMARY_MAX_TOKENS,
	IDLE_WARMUP_LIMIT,
	idleCacheTtl,
	type IdlePrecompactRequest,
	usesIdleCacheWarming,
} from "./policy.ts";
import { createSessionPrewarm, type WarmPromptCacheFn } from "./session-prewarm.ts";

export const CACHE_KEEPALIVE_ENTRY_TYPE = "cache-keepalive";
export const CACHE_WARM_PING_EVENT = "cache_warm_ping";

const GOAL_TIMER_EVENT = "goal_continuation_timer_state";
const REQUEST_TIMEOUT_MS = 25_000;
// Room for the preceding answer, new summary instruction and normal prefix variation.
const SUMMARY_INPUT_HEADROOM = 8_192;

interface SpendEntry {
	readonly sessionId: string;
	readonly sessionAttempts: number;
	readonly cumulativeEstimatedUsd: number;
}

const latestSpend: LoadReducer<Partial<SpendEntry> | undefined> = {
	initial: () => undefined,
	add: (previous, entry) => {
		if (entry.type !== "custom" || entry.customType !== CACHE_KEEPALIVE_ENTRY_TYPE) return previous;
		const spend = entry.data as Partial<SpendEntry> | undefined;
		return spend?.sessionId === undefined ? previous : spend;
	},
	withoutImages: true,
	mayMatchLine: (line) => line.includes(CACHE_KEEPALIVE_ENTRY_TYPE),
};
foldAtLoad(latestSpend);

export type CacheKeepAliveEntryData =
	| ({ readonly phase: "started" } & SpendEntry)
	| ({ readonly phase: "reserved"; readonly kind: "ping" | "summary" } & SpendEntry)
	| ({
			readonly phase: "ping";
			readonly iteration: number;
			readonly cacheRead: number;
			readonly cacheWrite: number;
			readonly estimatedCostUsd: number;
	  } & SpendEntry)
	| ({ readonly phase: "stopped"; readonly iterations: number; readonly stopReason: string } & SpendEntry);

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
		let personInput = false;
		let parked = false;
		let goalArmed = false;
		let attempts = 0;
		let sessionAttempts = 0;
		let idleSpend = 0;
		let sessionSpend = 0;
		let lastCacheTouchMs = 0;
		let promptTokens = 0;
		let longCacheConfirmed = false;
		let revision = 0;
		let pingModel: Model<Api> | undefined;

		function append(data: CacheKeepAliveEntryData): void {
			pi.appendEntry(CACHE_KEEPALIVE_ENTRY_TYPE, data);
		}

		function spendFields(): SpendEntry {
			return { sessionId: sessionId ?? "", sessionAttempts, cumulativeEstimatedUsd: sessionSpend };
		}

		function stop(reason: string): void {
			const wasOpen = stretchOpen;
			stretchOpen = false;
			unsubscribeRevision?.();
			unsubscribeRevision = undefined;
			if (timer !== undefined) clearTimeout(timer);
			timer = undefined;
			controller?.abort();
			controller = undefined;
			if (wasOpen) append({ phase: "stopped", iterations: attempts, stopReason: reason, ...spendFields() });
		}

		function canSpend(current: ExtensionContext, estimate: number): boolean {
			const policy = current.getPromptCacheKeepAliveSettings?.();
			return (
				policy !== undefined &&
				Number.isFinite(estimate) &&
				sessionSpend + estimate <= policy.maxCostUsdPerSession &&
				idleSpend + estimate <= (policy.maxCostUsdPerIdle ?? 4)
			);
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

		function reserve(kind: "ping" | "summary", estimate: number): void {
			sessionSpend += estimate;
			idleSpend += estimate;
			// Keep the reservation if the transport never reports usage, including on cancellation.
			append({ phase: "reserved", kind, ...spendFields() });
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
				return stop("no-cache-window");
			if (sessionAttempts >= settings.maxRequestsPerSession) return stop("max-requests");
			if (!canSpend(current, backgroundRequestCost(model, promptTokens))) return stop("cost-cap");
			const interval = (safeWait - (modelTtl - ttl) - Math.max(0, settings.marginSeconds)) * 1000;
			const elapsed = Date.now() - lastCacheTouchMs;
			if (interval <= 0 || elapsed >= ttl * 1000) return stop("cache-expired");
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
			const request = new AbortController();
			controller = request;
			const signal = request.signal;
			try {
				const { messages } = await current.sessionManager.buildSessionContext();
				if (signal.aborted) return;
				const preparation = await current.prepareProviderRequest?.(messages, { allowServerSearch: true });
				const prefix = await current.getPromptCachePrefixRequest?.({ signal });
				if (signal.aborted) return;
				if (prefix && prefix.status !== "ready") return stop("prefix-unavailable");
				const auth = await current.modelRegistry.getApiKeyAndHeaders(model, {
					sessionId: current.sessionManager.getSessionId(),
				});
				if (signal.aborted) return;
				if (!auth.ok) return stop("auth-unavailable");
				const authHeaders = auth.headers ?? {};
				const headers = preparation ? await preparation.transformHeaders(authHeaders) : authHeaders;
				if (signal.aborted) return;
				if (!currentStretch(current)) return stop("idle-ended");
				const target = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
				const ttl = idleCacheTtl(model, longCacheConfirmed);
				if (ttl === undefined || Date.now() - lastCacheTouchMs >= ttl * 1000) return stop("cache-expired");
				const estimate = backgroundRequestCost(model, promptTokens);
				if (!canSpend(current, estimate)) return stop("cost-cap");
				attempts++;
				sessionAttempts++;
				reserve("ping", estimate);
				const requestStartedAt = Date.now();
				const systemPrompt = current.getSystemPrompt();
				const stablePrefix = current.getSystemPromptStablePrefix?.();
				const result = await warm(
					target,
					{
						systemPrompt,
						...(stablePrefix !== undefined && systemPrompt.startsWith(stablePrefix)
							? { systemPromptStablePrefix: stablePrefix }
							: {}),
						messages: convertToLlm(filterContextExcludedMessages(preparation?.messages ?? messages)),
						tools: prefix?.request.context.tools,
					},
					{
						apiKey: auth.apiKey,
						headers,
						sessionId: current.sessionManager.getSessionId(),
						cacheRetention: model.cacheRetention,
						signal,
						timeoutMs: REQUEST_TIMEOUT_MS,
						onPayload: preparation
							? async (payload, model) => await preparation.transformPayload(payload, model)
							: undefined,
					},
				);
				if (signal.aborted) return;
				if (!result.supported) return stop("unsupported-model");
				const estimatedCostUsd = actualPingCost(model, result.usage, result.usageRaw);
				sessionSpend += estimatedCostUsd - estimate;
				idleSpend += estimatedCostUsd - estimate;
				append({
					phase: "ping",
					iteration: attempts,
					cacheRead: result.usage.cacheRead,
					cacheWrite: result.usage.cacheWrite,
					estimatedCostUsd,
					...spendFields(),
				});
				const cachedTokens = result.usage.cacheRead + result.usage.cacheWrite;
				pi.events?.emit(CACHE_WARM_PING_EVENT, {
					iteration: attempts,
					cachedTokens,
					ttlSeconds: ttl,
					estimatedCostUsd,
				});
				if (signal.aborted) return;
				if (!currentStretch(current)) return stop("idle-ended");
				// A hit on just the system/tools prefix can still rewrite nearly the whole conversation.
				const total = cachedTokens + result.usage.input;
				if (result.usage.cacheRead <= 0 || result.usage.cacheRead < Math.max(promptTokens, total) / 2) {
					return stop("cache-miss");
				}
				if (result.usage.cacheWrite > 0) {
					longCacheConfirmed = cacheWrite1h(result.usageRaw) >= result.usage.cacheWrite;
				}
				promptTokens = Math.max(promptTokens, total);
				lastCacheTouchMs = requestStartedAt;
				if (attempts < IDLE_WARMUP_LIMIT) {
					controller = undefined;
					return arm(current, model);
				}

				const usage = current.getContextUsage();
				const tokens = usage?.tokens ?? 0;
				const summaryCost = backgroundRequestCost(
					model,
					Math.max(tokens, promptTokens) + SUMMARY_INPUT_HEADROOM,
					IDLE_SUMMARY_MAX_TOKENS,
				);
				if (
					tokens < IDLE_COMPACTION_MIN_TOKENS ||
					!current.getCompactionSettings().enabled ||
					current.getCompactionSettings().idleCompactionEnabled === false
				)
					return stop("max-requests");
				if (!canSpend(current, summaryCost)) return stop("cost-cap");
				reserve("summary", summaryCost);
				pi.events?.emit(IDLE_PRECOMPACT_EVENT, { revision, signal } satisfies IdlePrecompactRequest);
			} catch {
				if (!signal.aborted) stop("provider-error");
			}
		}

		pi.events?.on(GOAL_TIMER_EVENT, (event) => {
			goalArmed = (event as { armed?: boolean })?.armed === true;
			if (goalArmed) stop("goal-timer-armed");
		});
		pi.on("session_start", async (event, nextCtx) => {
			if (event.sizesOnly) return;
			const nextSessionId = nextCtx.sessionManager.getSessionId();
			const sameSession = sessionId === nextSessionId;
			stop("session-restart");
			if (!sameSession) {
				sessionAttempts = 0;
				sessionSpend = 0;
				longCacheConfirmed = false;
				pingModel = undefined;
				if (nextCtx.mode === "tui") {
					const spent = await nextCtx.sessionManager.reduceHistory(latestSpend);
					if (spent?.sessionId === nextSessionId) {
						sessionAttempts = boundedLedgerNumber(spent.sessionAttempts);
						sessionSpend = boundedLedgerNumber(spent.cumulativeEstimatedUsd);
					}
				}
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
				if (kind === "prompt") personInput = true;
				stop(kind === "draft" ? "draft-input" : "user-input");
			});
		});

		pi.on("agent_end", (event, nextCtx) => {
			if (event.willRetry) return;
			const userTurn = personInput;
			personInput = false;
			if (!userTurn || event.aborted || !usesIdleCacheWarming(nextCtx)) return;
			const assistant = lastAssistant(event.messages);
			const usage = assistant?.usage;
			const model = nextCtx.model;
			if (!model || !usage || usage.cacheRead + usage.cacheWrite <= 0) return;
			if (model !== pingModel) longCacheConfirmed = false;
			if (usage.cacheWrite > 0) longCacheConfirmed = (usage.cacheWrite1h ?? 0) >= usage.cacheWrite;
			promptTokens = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
			pingModel = model;
			lastCacheTouchMs = Math.min(assistant?.timestamp ?? Date.now(), Date.now());
			revision = nextCtx.getMessageRevision();
			attempts = 0;
			idleSpend = 0;
			stretchOpen = !parked && !goalArmed;
			if (!stretchOpen) return;
			const revisionSignal = nextCtx.getIdleWorkSignal?.();
			if (revisionSignal) {
				const invalidate = () => stop("context-changed");
				revisionSignal.addEventListener("abort", invalidate, { once: true });
				unsubscribeRevision = () => revisionSignal.removeEventListener("abort", invalidate);
			}
			append({ phase: "started", ...spendFields() });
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
		pi.on("input", (event) => {
			if (event.attribution === "user") personInput = true;
			stop("user-input");
		});
		pi.on("message_end", (event) => {
			if (stretchOpen && event.message.role !== "assistant") stop("context-changed");
		});
		pi.on("session_before_compact", () => stop("compaction"));
		pi.on("session_compact", () => stop("compacted"));
		pi.on("session_abort", () => stop("session-abort"));
		pi.on("session_stop", () => {
			personInput = false;
			stop("session-stop");
		});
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

function cacheWrite1h(raw: unknown): number {
	return (
		(raw as { cache_creation?: { ephemeral_1h_input_tokens?: number } } | undefined)?.cache_creation
			?.ephemeral_1h_input_tokens ?? 0
	);
}

function actualPingCost(model: Model<Api>, usage: WarmPromptCacheUsage, raw: unknown): number {
	if (usage.cost) return usage.cost.total;
	const rates = costCardAt(model.cost, Date.now());
	const hasWriteSplit = (raw as { cache_creation?: unknown } | undefined)?.cache_creation != null;
	const longWrites = hasWriteSplit
		? Math.min(usage.cacheWrite, cacheWrite1h(raw))
		: resolvePromptCacheTtlSeconds(model) === 3600
			? usage.cacheWrite
			: 0;
	return (
		(usage.input * rates.input +
			usage.output * rates.output +
			usage.cacheRead * rates.cacheRead +
			(usage.cacheWrite + 0.6 * longWrites) * rates.cacheWrite) /
		1_000_000
	);
}

function boundedLedgerNumber(value: number | undefined): number {
	return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

export default createCacheKeepAliveExtension();
