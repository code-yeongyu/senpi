import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelsPublication, RefreshModelsContext } from "../src/models.ts";
import { InMemoryModelsStore } from "../src/models-store.ts";
import { voightProvider } from "../src/providers/voight.ts";

afterEach(() => vi.restoreAllMocks());

/** A row in the shape of the public list. */
function row(id: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id,
		name: `Name of ${id}`,
		context_length: 1000000,
		max_output_tokens: 32768,
		architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
		pricing: { prompt: "0.0000014", completion: "0.0000044", request: "0", input_cache_read: "0.00000026" },
		supported_parameters: ["max_tokens", "tools"],
		...fields,
	};
}

function serve(respond: () => Response) {
	return vi.spyOn(globalThis, "fetch").mockImplementation(async () => respond());
}

async function refreshContext(
	store: InMemoryModelsStore,
	overrides: Partial<RefreshModelsContext> = {},
): Promise<RefreshModelsContext> {
	return {
		credential: { type: "api_key", key: "test-key" },
		stored: await store.read("voight"),
		publish: async (publication: ModelsPublication) => {
			if (publication.persist) await store.write("voight", publication.persist);
			publication.update?.();
			return true;
		},
		allowNetwork: true,
		signal: new AbortController().signal,
		...overrides,
	};
}

describe("Voight model list", () => {
	it("keeps the models that call tools, with the limits, input and price of their row, and sends no key", async () => {
		const fetchSpy = serve(() =>
			Response.json({
				data: [
					row("z-ai/glm-5.4"),
					row("vendor/no-tools", { supported_parameters: ["max_tokens"] }),
					{ name: "a row without an id" },
					row("vendor/text-only", {
						name: undefined,
						context_length: null,
						max_output_tokens: null,
						architecture: { input_modalities: ["text"] },
						pricing: { prompt: "0.000000056", completion: "0.00000021" },
					}),
				],
			}),
		);
		const provider = voightProvider();
		await provider.refreshModels?.(await refreshContext(new InMemoryModelsStore()));

		const compat = {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsLongCacheRetention: false,
			maxTokensField: "max_tokens",
		};
		expect(provider.getModels()).toEqual([
			{
				id: "z-ai/glm-5.4",
				name: "Name of z-ai/glm-5.4",
				api: "openai-completions",
				provider: "voight",
				baseUrl: "https://gateway.voight.xyz/v1",
				reasoning: false,
				input: ["text", "image"],
				cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
				contextWindow: 1000000,
				maxTokens: 32768,
				compat,
			},
			{
				id: "vendor/text-only",
				name: "vendor/text-only",
				api: "openai-completions",
				provider: "voight",
				baseUrl: "https://gateway.voight.xyz/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0.056, output: 0.21, cacheRead: 0.056, cacheWrite: 0 },
				contextWindow: 32768,
				maxTokens: 8192,
				compat,
			},
		]);
		expect(String(fetchSpy.mock.calls[0]?.[0])).toBe("https://gateway.voight.xyz/v1/models");
		expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).get("authorization")).toBeNull();
	});

	it.each([
		["the request fails", () => new Response("busy", { status: 503 }), /503/],
		["the answer is not a list", () => Response.json({ models: [] }), /Invalid Voight model list/],
		["no model calls tools", () => Response.json({ data: [] }), /no models that call tools/],
	])("keeps the last list when %s", async (_case, respond, message) => {
		const store = new InMemoryModelsStore();
		const provider = voightProvider();
		serve(() => Response.json({ data: [row("z-ai/glm-5.4")] }));
		await provider.refreshModels?.(await refreshContext(store));

		serve(respond);
		await expect(provider.refreshModels?.(await refreshContext(store))).rejects.toThrow(message);
		expect(provider.getModels().map((model) => model.id)).toEqual(["z-ai/glm-5.4"]);
	});

	it("restores the saved list without the network", async () => {
		const store = new InMemoryModelsStore();
		const fetchSpy = serve(() => Response.json({ data: [row("z-ai/glm-5.4")] }));
		await voightProvider().refreshModels?.(await refreshContext(store));

		const restarted = voightProvider();
		await restarted.refreshModels?.(await refreshContext(store, { allowNetwork: false }));
		expect(restarted.getModels().map((model) => model.id)).toEqual(["z-ai/glm-5.4"]);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});
});

describe("Voight requests", () => {
	it("sends the chat request with its own key and the fields the gateway takes", async () => {
		serve(() => Response.json({ data: [row("z-ai/glm-5.4")] }));
		const provider = voightProvider();
		await provider.refreshModels?.(await refreshContext(new InMemoryModelsStore()));
		const model = provider.getModels()[0];
		if (!model) throw new Error("missing model");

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
				{ headers: { "content-type": "text/event-stream" } },
			);
		});

		const message = await provider
			.streamSimple(model, { messages: [{ role: "user", content: "hello", timestamp: 0 }] } as never, {
				apiKey: "voight-key",
				maxTokens: 1000,
			})
			.result();

		expect(message.stopReason).toBe("stop");
		expect(sent?.url).toBe("https://gateway.voight.xyz/v1/chat/completions");
		expect(sent?.authorization).toBe("Bearer voight-key");
		expect(sent?.body).toMatchObject({ model: "z-ai/glm-5.4", max_tokens: 1000, stream: true });
		expect(sent?.body).not.toHaveProperty("store");
	});
});
