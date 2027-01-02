import {
	resolvePromptCacheTtlSeconds,
	supportsAnthropicCacheWarming,
	type AnthropicPromptCacheRequest,
	type Api,
	type Model,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "../../types.ts";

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
	warmupCount: number;
	onDone: (outcome: "applied" | "skipped" | "attempted") => void;
}

export function usesIdleCacheWarming(ctx: ExtensionContext): boolean {
	const safeWait = ctx.getPromptCacheSafeWaitSeconds?.();
	return (
		ctx.mode === "tui" &&
		ctx.getPromptCacheKeepAliveSettings?.()?.enabled === true &&
		ctx.model?.api === "anthropic-messages" &&
		supportsAnthropicCacheWarming(ctx.model) &&
		resolvePromptCacheTtlSeconds(ctx.model) !== undefined &&
		safeWait !== undefined &&
		Number.isFinite(safeWait)
	);
}

export function idleCacheTtl(model: Model<Api>, confirmedLong: boolean): number | undefined {
	const configured = resolvePromptCacheTtlSeconds(model);
	return configured === undefined || confirmedLong ? configured : Math.min(configured, 300);
}
