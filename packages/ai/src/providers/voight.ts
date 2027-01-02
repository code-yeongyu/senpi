import { openAICompletionsApi } from "../api/openai-completions.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider, type RefreshModelsContext } from "../models.ts";
import type { Model } from "../types.ts";

const VOIGHT_BASE_URL = "https://gateway.voight.xyz/v1";
const REQUEST_TIMEOUT_MS = 30_000;
/** Limits for a model whose row publishes none. */
const DEFAULT_CONTEXT_WINDOW = 32768;
const DEFAULT_MAX_TOKENS = 8192;

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function includes(value: unknown, entry: string): boolean {
	return Array.isArray(value) && value.includes(entry);
}

function positiveInteger(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

/** `"0.0000014"` dollars per token -> 1.4 dollars per million tokens. */
function perMillion(value: unknown): number {
	const perToken = Number(value ?? 0);
	// Per-token decimals scale to float noise; 12 significant digits remove it.
	return Number.isFinite(perToken) && perToken > 0 ? Number((perToken * 1_000_000).toPrecision(12)) : 0;
}

function toVoightModel(value: unknown): Model<"openai-completions">[] {
	const entry = record(value);
	if (typeof entry.id !== "string" || entry.id === "" || !includes(entry.supported_parameters, "tools")) return [];
	const pricing = record(entry.pricing);
	const input = perMillion(pricing.prompt);
	return [
		{
			id: entry.id,
			name: typeof entry.name === "string" && entry.name !== "" ? entry.name : entry.id,
			api: "openai-completions",
			provider: "voight",
			baseUrl: VOIGHT_BASE_URL,
			// The list names no effort levels, so none are offered and each model runs at its own default.
			reasoning: false,
			input: includes(record(entry.architecture).input_modalities, "image") ? ["text", "image"] : ["text"],
			cost: {
				input,
				output: perMillion(pricing.completion),
				// Without a cached price, cached input is billed at the input price.
				cacheRead: pricing.input_cache_read === undefined ? input : perMillion(pricing.input_cache_read),
				cacheWrite: 0,
			},
			contextWindow: positiveInteger(entry.context_length, DEFAULT_CONTEXT_WINDOW),
			maxTokens: positiveInteger(entry.max_output_tokens, DEFAULT_MAX_TOKENS),
			compat: {
				supportsStore: false,
				supportsDeveloperRole: false,
				supportsLongCacheRetention: false,
				maxTokensField: "max_tokens",
			},
		},
	];
}

async function fetchVoightModels(context: RefreshModelsContext): Promise<Model<"openai-completions">[]> {
	// The list is public, so the request carries no key.
	const response = await fetch(`${VOIGHT_BASE_URL}/models`, {
		headers: { accept: "application/json" },
		signal: AbortSignal.any([context.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
	});
	if (!response.ok) throw new Error(`Could not load the Voight model list: ${response.status}`);
	const { data } = record(await response.json());
	if (!Array.isArray(data)) throw new Error("Invalid Voight model list");
	const models = data.flatMap(toVoightModel);
	if (models.length === 0) throw new Error("The Voight model list has no models that call tools");
	return models;
}

export function voightProvider(): Provider<"openai-completions"> {
	return createProvider({
		id: "voight",
		name: "Voight",
		baseUrl: VOIGHT_BASE_URL,
		auth: { apiKey: envApiKeyAuth("Voight API key", ["VOIGHT_API_KEY"]) },
		models: [],
		fetchModels: fetchVoightModels,
		api: openAICompletionsApi(),
	});
}
