import {
	type Api,
	calculateCost,
	type Context,
	isOpenAIResponsesPromptCacheModel,
	type Model,
	type Usage,
	type WarmPromptCacheOptions,
	type WarmPromptCacheResult,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "../../types.ts";
import type { UserActivityKind } from "../../user-activity.ts";
import { PROMPT_CACHE_PREWARM_ENTRY_TYPE, type PromptCachePrewarmEntryData } from "./prewarm-entry.ts";

const PROMPT_CACHE_PREWARM_TIMEOUT_MS = 30_000;

type WarmedPromptCache = Extract<WarmPromptCacheResult, { supported: true }>;

export type WarmPromptCacheFn = (
	model: Model<any>,
	context: Context,
	options?: WarmPromptCacheOptions,
) => Promise<WarmPromptCacheResult>;

export interface SessionPrewarmDependencies {
	readonly warm: WarmPromptCacheFn;
	readonly isPrewarmModel?: ((model: Model<any>) => boolean) | undefined;
}

export interface SessionPrewarm {
	start(ctx: ExtensionContext): void;
	cancel(): void;
}

/**
 * Arm at session start, then prewarm once on the first draft edit (senpi#3140).
 * A submitted prompt consumes the opportunity: the real request warms its own prefix.
 * The request is the host's `getPromptCachePrefixRequest()` prefix, the first user turn's
 * request with an empty conversation, because the platform reuses a prefix only up to a
 * block boundary: a prewarmed system prompt that stops short of the turn's is never read.
 * When the host cannot build that prefix without side effects (an extension handler that is
 * not preview-safe, or a user prompt that already started its turn), a `skipped` entry
 * records why (senpi#2115).
 * The request runs detached from the turn pipeline, so it can never delay or fail the
 * first user turn; its billed usage is recorded as a custom entry that session stats count.
 */
export function createSessionPrewarm(pi: ExtensionAPI, dependencies: SessionPrewarmDependencies): SessionPrewarm {
	const isPrewarmModel = dependencies.isPrewarmModel ?? isOpenAIResponsesPromptCacheModel;
	let current: AbortController | undefined;
	let context: ExtensionContext | undefined;
	let used = false;
	let submitted = false;
	let parked = false;
	let unsubscribeActivity: (() => void) | undefined;

	function cancel(): void {
		current?.abort();
		current = undefined;
	}

	async function run(ctx: ExtensionContext, model: Model<any>, controller: AbortController): Promise<void> {
		const { signal } = controller;
		try {
			const prefix = await ctx.getPromptCachePrefixRequest?.({ signal });
			if (signal.aborted || prefix === undefined) return;
			if (prefix.status === "skipped") {
				append({ phase: "skipped", provider: model.provider, model: model.id, reason: prefix.reason });
				return;
			}
			const { request } = prefix;
			if (submitted || !startupPrewarmEnabled(ctx)) return;
			const result = await dependencies.warm(request.model, request.context, {
				...request.options,
				signal,
				timeoutMs: PROMPT_CACHE_PREWARM_TIMEOUT_MS,
			});
			if (signal.aborted || !result.supported) return;
			append({ phase: "warmed", provider: model.provider, model: model.id, usage: warmUsage(model, result) });
		} catch (error) {
			if (signal.aborted) return;
			const message = error instanceof Error ? error.message : String(error);
			append({ phase: "failed", provider: model.provider, model: model.id, error: message });
		} finally {
			if (current === controller) current = undefined;
		}
	}

	function append(data: PromptCachePrewarmEntryData): void {
		pi.appendEntry(PROMPT_CACHE_PREWARM_ENTRY_TYPE, data);
	}

	function onActivity(kind: UserActivityKind): void {
		if (kind === "prompt") {
			submitted = true;
			used = true;
			return;
		}
		if (context === undefined || parked || used) return;
		used = true;
		const ctx = context;
		const model = ctx.model;
		if (
			!startupPrewarmEnabled(ctx) ||
			model === undefined ||
			model.cacheRetention === "none" ||
			!isPrewarmModel(model) ||
			!ctx.isIdle() ||
			ctx.hasPendingMessages()
		)
			return;
		const controller = new AbortController();
		current = controller;
		void run(ctx, model, controller);
	}
	pi.on("model_select", (_event, ctx) => {
		cancel();
		context = ctx;
	});
	pi.on("session_parked", () => {
		parked = true;
		cancel();
	});
	pi.on("session_resumed", (_event, ctx) => {
		parked = false;
		context = ctx;
	});
	pi.on("session_shutdown", () => {
		unsubscribeActivity?.();
		unsubscribeActivity = undefined;
		context = undefined;
		cancel();
	});

	return {
		start(ctx) {
			cancel();
			unsubscribeActivity?.();
			context = ctx;
			used = false;
			submitted = false;
			parked = false;
			unsubscribeActivity = ctx.onUserActivity?.(onActivity);
		},
		cancel,
	};
}

/** What a warm request was billed: as its provider priced it, otherwise by the model's price card. */
export function warmUsage(model: Model<Api>, { usage, usageRaw }: WarmedPromptCache): Usage {
	const billed: Usage = {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		cacheWrite1h: cacheWrite1h(usageRaw),
		totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
		cost: usage.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	if (usage.cost === undefined) calculateCost(model, billed);
	return billed;
}

/** Tokens written to the one-hour cache, which costs more than the short one. */
export function cacheWrite1h(raw: unknown): number {
	return (
		(raw as { cache_creation?: { ephemeral_1h_input_tokens?: number } } | undefined)?.cache_creation
			?.ephemeral_1h_input_tokens ?? 0
	);
}

function startupPrewarmEnabled(ctx: ExtensionContext): boolean {
	const settings = ctx.getPromptCacheKeepAliveSettings?.();
	return (settings?.startupPrewarmEnabled ?? settings?.enabled) === true;
}
