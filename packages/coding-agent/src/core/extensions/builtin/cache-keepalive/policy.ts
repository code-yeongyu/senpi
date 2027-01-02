import {
	costCardAt,
	resolvePromptCacheTtlSeconds,
	supportsAnthropicCacheWarming,
	type AnthropicPromptCacheRequest,
	type Api,
	type Model,
	type Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "../../types.ts";

export const IDLE_WARMUP_LIMIT = 3;
export const IDLE_COMPACTION_MIN_TOKENS = 100_000;
export const IDLE_SUMMARY_MAX_TOKENS = 4096;
export const IDLE_PRECOMPACT_EVENT = "cache_idle_precompact";
export const IDLE_CACHE_STATE_EVENT = "cache_idle_state";
export interface IdleCacheState {
	revision: number;
	state: "warming" | "fallback";
}

export interface IdlePrecompactRequest {
	revision: number;
	signal: AbortSignal;
	prefix: AnthropicPromptCacheRequest;
	onUsage: (usage: Usage) => void;
	onDone: (applied: boolean) => void;
}

export function usesIdleCacheWarming(ctx: ExtensionContext): boolean {
	return (
		ctx.mode === "tui" &&
		ctx.getPromptCacheKeepAliveSettings?.()?.enabled === true &&
		ctx.model?.api === "anthropic-messages" &&
		supportsAnthropicCacheWarming(ctx.model)
	);
}

export function idleCacheTtl(model: Model<Api>, confirmedLong: boolean): number | undefined {
	const configured = resolvePromptCacheTtlSeconds(model);
	return configured === undefined || confirmedLong ? configured : Math.min(configured, 300);
}

export function backgroundRequestCost(model: Model<Api>, input: number, output = 0): number {
	if (model.cost.unknown) return Number.POSITIVE_INFINITY;
	const rates = costCardAt(model.cost, Date.now());
	// A long-cache request can be billed at the 1h write rate even if its response omits the split.
	const writeRate = rates.cacheWrite * (resolvePromptCacheTtlSeconds(model) === 3600 ? 1.6 : 1);
	return (input * Math.max(rates.input, rates.cacheRead, writeRate) + output * rates.output) / 1_000_000;
}
