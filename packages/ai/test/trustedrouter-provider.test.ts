import { afterEach, describe, expect, it, vi } from "vitest";
import {
	calculateCost,
	getSupportedThinkingLevels,
	type ModelsPublication,
	type RefreshModelsContext,
} from "../src/models.ts";
import { InMemoryModelsStore } from "../src/models-store.ts";
import { trustedrouterProvider } from "../src/providers/trustedrouter.ts";
import type { AssistantMessage, Model } from "../src/types.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const LIST_URL = "https://api.trustedrouter.com/v1/models?output_modalities=text";

/** A row in the shape of the public list. */
function row(id: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id,
		name: `Name of ${id}`,
		context_length: 262144,
		architecture: { input_modalities: ["text"], output_modalities: ["text"] },
		pricing: { prompt: "0.00000060135", completion: "0.000003587", input_cache_read: "0.00000015825" },
		top_provider: { context_length: 262144, max_completion_tokens: 65536 },
		supported_parameters: ["tools", "max_tokens"],
		trustedrouter: { capabilities: { reasoning_effort: null } },
		...fields,
	};
}

function serve(rows: unknown[]) {
	return vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (input) =>
			String(input) === LIST_URL ? Response.json({ data: rows }) : new Response("not found", { status: 404 }),
		);
}

async function refreshContext(
	store: InMemoryModelsStore,
	overrides: Partial<RefreshModelsContext> = {},
): Promise<RefreshModelsContext> {
	return {
		credential: { type: "api_key", key: "test-key" },
		stored: await store.read("trustedrouter"),
		publish: async (publication: ModelsPublication) => {
			if (publication.persist === null) await store.delete("trustedrouter");
			else if (publication.persist) await store.write("trustedrouter", publication.persist);
			publication.update?.();
			return true;
		},
		allowNetwork: true,
		signal: new AbortController().signal,
		...overrides,
	};
}

async function listed(rows: unknown[]): Promise<readonly Model<"openai-completions">[]> {
	serve(rows);
	const provider = trustedrouterProvider();
	await provider.refreshModels?.(await refreshContext(new InMemoryModelsStore()));
	return provider.getModels();
}

async function listedOne(id: string, fields: Record<string, unknown> = {}): Promise<Model<"openai-completions">> {
	const [model] = await listed([row(id, fields)]);
	if (!model) throw new Error(`missing ${id}`);
	return model;
}

describe("TrustedRouter model list", () => {
	it("keeps every model that calls tools, with the limits, input and price of its row", async () => {
		const rows = Array.from({ length: 1500 }, (_, index) => row(`vendor/model-${index}`));
		const models = await listed([
			row("moonshotai/kimi-k3.1-pro", { architecture: { input_modalities: ["text", "image"] } }),
			row("vendor/no-tools", { supported_parameters: ["max_tokens"] }),
			{ name: "a row without an id" },
			...rows,
		]);

		expect(models).toHaveLength(1501);
		expect(models[0]).toEqual({
			id: "moonshotai/kimi-k3.1-pro",
			name: "Name of moonshotai/kimi-k3.1-pro",
			api: "openai-completions",
			provider: "trustedrouter",
			baseUrl: "https://api.trustedrouter.com/v1",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0.60135, output: 3.587, cacheRead: 0.15825, cacheWrite: 0 },
			contextWindow: 262144,
			maxTokens: 65536,
			compat: {
				supportsStore: false,
				supportsDeveloperRole: false,
				supportsLongCacheRetention: false,
				maxTokensField: "max_tokens",
			},
		});
	});

	it("reads the public list without a key", async () => {
		const fetchSpy = serve([row("vendor/model")]);
		const provider = trustedrouterProvider();
		await provider.refreshModels?.(await refreshContext(new InMemoryModelsStore()));

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).get("authorization")).toBeNull();
	});

	it("falls back to safe limits when a row has none", async () => {
		expect(
			await listedOne("vendor/model", { context_length: null, top_provider: { max_completion_tokens: null } }),
		).toMatchObject({ contextWindow: 128000, maxTokens: 16384 });
		expect(
			await listedOne("vendor/small", { context_length: 8192, top_provider: { context_length: 8192 } }),
		).toMatchObject({ contextWindow: 8192, maxTokens: 8192 });
	});

	it("reuses a saved list for an hour, and reads it again after that or on request", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T00:00:00Z") });
		const store = new InMemoryModelsStore();
		const fetchSpy = serve([row("vendor/first")]);
		await trustedrouterProvider().refreshModels?.(await refreshContext(store));

		vi.setSystemTime(new Date("2026-12-27T00:59:00Z"));
		const restarted = trustedrouterProvider();
		await restarted.refreshModels?.(await refreshContext(store));
		expect(restarted.getModels().map((model) => model.id)).toEqual(["vendor/first"]);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		await restarted.refreshModels?.(await refreshContext(store, { force: true }));
		expect(fetchSpy).toHaveBeenCalledTimes(2);

		vi.setSystemTime(new Date("2026-12-27T02:00:00Z"));
		await restarted.refreshModels?.(await refreshContext(store));
		expect(fetchSpy).toHaveBeenCalledTimes(3);
	});

	it.each([
		["the request fails", () => new Response("busy", { status: 503 }), /503/],
		["the answer is not a list", () => Response.json({ models: [] }), /Invalid TrustedRouter model list/],
		["no model calls tools", () => Response.json({ data: [] }), /no models that call tools/],
	])("keeps the last list when %s", async (_case, respond, message) => {
		const store = new InMemoryModelsStore();
		serve([row("vendor/first")]);
		const provider = trustedrouterProvider();
		await provider.refreshModels?.(await refreshContext(store));

		vi.spyOn(globalThis, "fetch").mockImplementation(async () => respond());
		await expect(provider.refreshModels?.(await refreshContext(store, { force: true }))).rejects.toThrow(message);
		expect(provider.getModels().map((model) => model.id)).toEqual(["vendor/first"]);
		expect((await store.read("trustedrouter"))?.models.map((model) => model.id)).toEqual(["vendor/first"]);
	});
});

describe("TrustedRouter thinking levels", () => {
	const reasoning = (
		verified: string[] | null,
		listedEfforts: string[] | undefined,
		mandatory: boolean,
		on: boolean,
	) => ({
		trustedrouter: { capabilities: { reasoning_effort: verified } },
		...(listedEfforts
			? { reasoning: { mandatory, default_enabled: on, supported_efforts: listedEfforts, default_effort: null } }
			: {}),
	});

	it.each([
		[
			"verified efforts win over listed ones",
			reasoning(["high", "max"], ["xhigh", "high", "none"], false, true),
			["high", "max"],
		],
		[
			"listed efforts are used when none are verified",
			reasoning(null, ["max", "high", "low"], true, true),
			["low", "high", "max"],
		],
		["none makes off available", reasoning(["none", "low", "high"], undefined, false, true), ["off", "low", "high"]],
		[
			"off is offered when the model only reasons on request",
			reasoning(["low", "high"], ["high", "low"], false, false),
			["off", "low", "high"],
		],
		["no named effort means no level control", reasoning(null, [], false, true), ["off"]],
		["an empty verified list means no level control", reasoning([], ["high", "low"], false, true), ["off"]],
	])("%s", async (_case, fields, levels) => {
		const model = await listedOne("vendor/model", fields);
		expect(getSupportedThinkingLevels(model)).toEqual(levels);
		expect(model.reasoning).toBe(levels.length > 1);
	});
});

describe("TrustedRouter prices", () => {
	it("applies the long-prompt tiers", async () => {
		const { cost } = await listedOne("google/gemini-3.1-pro-preview", {
			pricing: {
				prompt: "0.00000211",
				completion: "0.00001266",
				input_cache_read: "0.000000211",
				tiers: [
					{
						max_prompt_tokens: 200000,
						prompt: "0.00000211",
						completion: "0.00001266",
						input_cache_read: "0.000000211",
					},
					{
						max_prompt_tokens: null,
						prompt: "0.00000422",
						completion: "0.00001899",
						input_cache_read: "0.000000422",
					},
				],
			},
		});
		expect(cost).toEqual({
			input: 2.11,
			output: 12.66,
			cacheRead: 0.211,
			cacheWrite: 0,
			tiers: [{ inputTokensAbove: 200000, input: 4.22, output: 18.99, cacheRead: 0.422, cacheWrite: 0 }],
		});
	});

	it("marks and prices prompt caching for Claude models only", async () => {
		const [claude, other] = await listed([
			row("anthropic/claude-opus-5.6", { pricing: { prompt: "0.000004", completion: "0.00002" } }),
			row("z-ai/glm-5.3"),
		]);
		expect(claude?.compat?.cacheControlFormat).toBe("anthropic");
		expect(claude?.cost.cacheWrite).toBe(5);
		expect(other?.compat?.cacheControlFormat).toBeUndefined();
	});

	it("reports the cost of a pool as unknown, not as free or as its cheapest model", async () => {
		const model = await listedOne("trustedrouter/auto", {
			pricing: {
				prompt: "0.00000002",
				completion: "0.00000007",
				prompt_max: "0.0000006",
				completion_max: "0.0000035",
			},
		});
		const usage: AssistantMessage["usage"] = {
			input: 1000,
			output: 1000,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		calculateCost(model, usage);
		expect(usage.costUnknown).toBe(true);
	});
});

describe("TrustedRouter requests", () => {
	it("sends the chat request with its own key, the listed effort and cache markers", async () => {
		const model = await listedOne("anthropic/claude-opus-5.6", {
			reasoning: { mandatory: true, default_enabled: false, supported_efforts: ["max", "high", "low"] },
		});
		let sent: { url: string; authorization: string | null; body: Record<string, unknown> } | undefined;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			sent = {
				url: request.url,
				authorization: request.headers.get("authorization"),
				body: (await request.json()) as Record<string, unknown>,
			};
			const chunk = (delta: object, finish_reason: string | null) =>
				`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: model.id, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
			return new Response(
				`${chunk({ role: "assistant", content: "hi" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
				{
					headers: { "content-type": "text/event-stream" },
				},
			);
		});

		const message = await trustedrouterProvider()
			.streamSimple(model, { messages: [{ role: "user", content: "hello", timestamp: 0 }] } as never, {
				apiKey: "tr-key",
				reasoning: "high",
			})
			.result();

		expect(message.stopReason).toBe("stop");
		expect(sent?.url).toBe("https://api.trustedrouter.com/v1/chat/completions");
		expect(sent?.authorization).toBe("Bearer tr-key");
		expect(sent?.body).toMatchObject({ model: "anthropic/claude-opus-5.6", reasoning_effort: "high", stream: true });
		expect(sent?.body).not.toHaveProperty("store");
		expect(JSON.stringify(sent?.body.messages)).toContain('"cache_control":{"type":"ephemeral"}');
	});
});
