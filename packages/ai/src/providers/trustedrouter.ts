import { openAICompletionsApi } from "../api/openai-completions.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider, type RefreshModelsContext } from "../models.ts";
import type { Model, ModelCost, ModelCostRates, ThinkingLevelMap } from "../types.ts";

const TRUSTEDROUTER_BASE_URL = "https://api.trustedrouter.com/v1";
const TRUSTEDROUTER_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;
/** Max output for a model the list publishes no output limit for. */
const UNPUBLISHED_MAX_OUTPUT_TOKENS = 16384;

type TrustedRouterModel = Model<"openai-completions">;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
	return isRecord(value) ? value : {};
}

function stringList(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function positiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** `"0.00000422"` dollars per token -> 4.22 dollars per million tokens. */
function perMillion(value: unknown): number | undefined {
	const perToken = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	if (typeof perToken !== "number" || !Number.isFinite(perToken) || perToken < 0) return undefined;
	// Per-token decimals scale to float noise; 12 significant digits remove it.
	return Number((perToken * 1_000_000).toPrecision(12));
}

function costRates(id: string, prices: Record<string, unknown>): ModelCostRates | undefined {
	const input = perMillion(prices.prompt);
	const output = perMillion(prices.completion);
	if (input === undefined || output === undefined) return undefined;
	return {
		input,
		output,
		cacheRead: perMillion(prices.input_cache_read) ?? 0,
		// A five-minute Claude cache write costs 1.25 times the input price; the list has no field for it.
		// https://trustedrouter.com/docs/prompt-caching
		cacheWrite:
			perMillion(prices.input_cache_write) ??
			(id.startsWith("anthropic/") ? Number((input * 1.25).toPrecision(12)) : 0),
	};
}

function modelCost(id: string, pricing: Record<string, unknown>): ModelCost {
	const base = costRates(id, pricing);
	// `*_max` marks a pool such as `trustedrouter/auto`: the bill is the price of the model that answers.
	if (!base || pricing.prompt_max !== undefined || pricing.completion_max !== undefined) {
		return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknown: true };
	}
	// Tiers run from short to long prompts. Each starts above the `max_prompt_tokens` of the one before it.
	const listed = Array.isArray(pricing.tiers) ? pricing.tiers.map(record) : [];
	const tiers = listed.slice(1).flatMap((tier, index) => {
		const inputTokensAbove = positiveInteger(listed[index]?.max_prompt_tokens);
		const rates = costRates(id, tier);
		return inputTokensAbove !== undefined && rates ? [{ inputTokensAbove, ...rates }] : [];
	});
	return tiers.length > 0 ? { ...base, tiers } : base;
}

/**
 * The levels the model takes as `reasoning_effort`: those the gateway verified, else those the model's maker
 * documents. Undefined when the list names none, so no effort is ever guessed.
 */
function thinkingLevelMap(entry: Record<string, unknown>): ThinkingLevelMap | undefined {
	const reasoning = record(entry.reasoning);
	const verified = record(record(entry.trustedrouter).capabilities).reasoning_effort;
	const efforts = new Set(stringList(Array.isArray(verified) ? verified : reasoning.supported_efforts));
	const level = <TLevel extends string>(name: TLevel): TLevel | null => (efforts.has(name) ? name : null);
	const map: ThinkingLevelMap = {
		minimal: level("minimal"),
		low: level("low"),
		medium: level("medium"),
		high: level("high"),
		xhigh: level("xhigh"),
		max: level("max"),
	};
	if (Object.values(map).every((value) => value === null)) return undefined;
	if (efforts.has("none")) return { off: "none", ...map };
	// Without `none`, off is real only where the model does not reason until it is asked to.
	return reasoning.mandatory === false && reasoning.default_enabled === false ? map : { off: null, ...map };
}

function toTrustedRouterModel(baseUrl: string, entry: unknown): TrustedRouterModel | undefined {
	if (!isRecord(entry) || typeof entry.id !== "string" || entry.id === "") return undefined;
	if (!stringList(entry.supported_parameters).includes("tools")) return undefined;
	const limits = record(entry.top_provider);
	const contextWindow = positiveInteger(limits.context_length) ?? positiveInteger(entry.context_length) ?? 128000;
	const levels = thinkingLevelMap(entry);
	return {
		id: entry.id,
		name: typeof entry.name === "string" && entry.name !== "" ? entry.name : entry.id,
		api: "openai-completions",
		provider: "trustedrouter",
		baseUrl,
		reasoning: levels !== undefined,
		...(levels ? { thinkingLevelMap: levels } : {}),
		input: stringList(record(entry.architecture).input_modalities).includes("image") ? ["text", "image"] : ["text"],
		cost: modelCost(entry.id, record(entry.pricing)),
		contextWindow,
		maxTokens: Math.min(
			positiveInteger(limits.max_completion_tokens) ?? UNPUBLISHED_MAX_OUTPUT_TOKENS,
			contextWindow,
		),
		compat: {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsLongCacheRetention: false,
			maxTokensField: "max_tokens",
			// Claude caches only marked content; the other models cache on their own.
			...(entry.id.startsWith("anthropic/") ? { cacheControlFormat: "anthropic" as const } : {}),
		},
	};
}

async function fetchTrustedRouterModels(baseUrl: string, context: RefreshModelsContext): Promise<TrustedRouterModel[]> {
	// The list is public, so the request carries no key.
	const url = `${baseUrl}/models?output_modalities=text`;
	const response = await fetch(url, {
		headers: { accept: "application/json" },
		signal: AbortSignal.any([context.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
	});
	if (!response.ok) throw new Error(`Could not load the TrustedRouter model list from ${url}: ${response.status}`);
	const listing: unknown = await response.json();
	if (!isRecord(listing) || !Array.isArray(listing.data)) throw new Error("Invalid TrustedRouter model list");
	const models = listing.data.flatMap((entry) => toTrustedRouterModel(baseUrl, entry) ?? []);
	if (models.length === 0) throw new Error("The TrustedRouter model list has no models that call tools");
	return models;
}

export function trustedrouterProvider(): Provider<"openai-completions"> {
	const provider = createProvider({
		id: "trustedrouter",
		name: "TrustedRouter",
		baseUrl: TRUSTEDROUTER_BASE_URL,
		auth: { apiKey: envApiKeyAuth("TrustedRouter API key", ["TRUSTEDROUTER_API_KEY"]) },
		models: [],
		fetchModels: (context) => fetchTrustedRouterModels(TRUSTEDROUTER_BASE_URL, context),
		api: openAICompletionsApi(),
	});
	return {
		...provider,
		// The list is large and pickers ask for it each time they open, so a saved one is read again hourly at most.
		refreshModels: async (context) => {
			const age = Date.now() - (context.stored?.checkedAt ?? 0);
			const fresh =
				!context.force &&
				(context.stored?.models.length ?? 0) > 0 &&
				age >= 0 &&
				age < TRUSTEDROUTER_REFRESH_INTERVAL_MS;
			await provider.refreshModels?.(fresh ? { ...context, allowNetwork: false } : context);
		},
	};
}
