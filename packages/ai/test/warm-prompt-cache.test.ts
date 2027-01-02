import { normalizeContext } from "../src/utils/transcript.ts";
import { streamSimple } from "../src/api/anthropic-messages.ts";
import { describe, expect, it, vi } from "vitest";
import { warmPromptCache } from "../src/api/warm-prompt-cache.ts";
import type { Context, Model, SimpleStreamOptions } from "../src/types.ts";
import { catalogModel } from "./catalog-model.ts";

// A native Anthropic model on budget-based thinking, the shape these requests were written against;
// picked by capability so a catalog refresh can retire ids (senpi#2584).
const nativeModel = catalogModel(
	"anthropic",
	"anthropic-messages",
	(m) => m.reasoning && m.thinkingLevelMap === undefined && m.compat?.forceAdaptiveThinking === undefined,
	"reasoning model on budget-based thinking",
);

const context: Context = {
	systemPrompt: "You are concise.\n\nKeep tool outputs short.",
	systemPromptStablePrefix: "You are concise.",
	messages: [{ role: "user", content: "Hello", timestamp: 1 }],
	tools: [
		{
			name: "lookup",
			description: "Look something up",
			parameters: {
				type: "object",
				properties: { query: { type: "string" } },
				required: ["query"],
			},
		},
	],
};

function jsonResponse(body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

describe("warmPromptCache", () => {
	it("sends a native Anthropic max_tokens:0 request and parses usage", async () => {
		let requestBody: Record<string, unknown> | undefined;
		const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return jsonResponse({
				id: "msg_warm",
				type: "message",
				role: "assistant",
				content: [],
				model: nativeModel.id,
				stop_reason: "max_tokens",
				stop_sequence: null,
				usage: {
					input_tokens: 120,
					output_tokens: 0,
					cache_read_input_tokens: 90,
					cache_creation_input_tokens: 30,
				},
			});
		});

		const result = await warmPromptCache(nativeModel, context, {
			apiKey: "test-key",
			fetch,
		});

		expect(fetch).toHaveBeenCalledOnce();
		expect(requestBody).toMatchObject({ max_tokens: 0, model: nativeModel.id });
		expect(requestBody).not.toHaveProperty("stream");
		expect(requestBody).not.toHaveProperty("thinking");
		expect(requestBody).not.toHaveProperty("tool_choice");
		expect(JSON.stringify(requestBody)).toContain('"cache_control"');
		expect(result).toEqual({
			supported: true,
			usage: { input: 120, output: 0, cacheRead: 90, cacheWrite: 30 },
			usageRaw: {
				input_tokens: 120,
				output_tokens: 0,
				cache_read_input_tokens: 90,
				cache_creation_input_tokens: 30,
			},
		});
	});

	it.each(["medium", "low"] as const)(
		"replays the accepted %s turn and guards the summary prefix",
		async (reasoning) => {
			const adaptive = {
				...nativeModel,
				compat: { ...nativeModel.compat, forceAdaptiveThinking: true, supportsMidConvoEffort: true },
			};
			const requests: Record<string, unknown>[] = [];
			const usage = { input_tokens: 4, output_tokens: 0, cache_read_input_tokens: 12_000 };
			const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				requests.push(body);
				if (!body.stream) return jsonResponse({ usage });
				const events = [
					{ type: "message_start", message: { id: "msg_1", usage } },
					{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
					{ type: "message_stop" },
				];
				return new Response(
					events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
					{
						headers: { "content-type": "text/event-stream" },
					},
				);
			});
			let prefix: Parameters<NonNullable<SimpleStreamOptions["onAnthropicPromptCacheRequest"]>>[0] | undefined;
			await streamSimple(adaptive, normalizeContext(context), {
				apiKey: "test-key",
				fetch,
				reasoning,
				toolChoice: "auto",
				onAnthropicPromptCacheRequest: (request) => {
					prefix = request;
				},
			}).result();
			expect(prefix).toBeDefined();
			const controller = new AbortController();
			const warmed = await prefix?.warm(controller.signal, 25_000);
			const { stream, ...turn } = requests[0] ?? {};
			expect(stream).toBe(true);
			expect(turn).toHaveProperty("thinking.type", "adaptive");
			expect(turn).toHaveProperty("output_config.effort");
			expect(turn).toHaveProperty("tool_choice.type", "auto");
			expect(turn.system).toEqual([
				expect.objectContaining({
					text: "You are concise.",
					cache_control: expect.objectContaining({ type: "ephemeral" }),
				}),
				{ type: "text", text: "\n\nKeep tool outputs short." },
			]);
			expect(requests[1]).toEqual({ ...turn, max_tokens: 0 });
			expect(warmed?.usage.cacheRead).toBe(12_000);

			const fork = normalizeContext({
				...context,
				messages: [
					...context.messages,
					{
						role: "assistant",
						api: adaptive.api,
						provider: adaptive.provider,
						model: adaptive.id,
						content: [{ type: "text", text: "Answer" }],
						stopReason: "stop",
						timestamp: 2,
						usage: {
							input: 4,
							output: 1,
							cacheRead: 12_000,
							cacheWrite: 0,
							totalTokens: 12_005,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
					{ role: "user", content: "Summarize", timestamp: 3 },
				],
			});
			const options = { apiKey: "test-key", fetch, reasoning, requireAnthropicPromptCache: prefix, maxTokens: 4096 };
			await streamSimple(adaptive, fork, { ...options, toolChoice: "auto" }).result();
			expect(requests).toHaveLength(3);
			expect(requests[2]).toMatchObject({
				thinking: turn.thinking,
				output_config: turn.output_config,
				tool_choice: turn.tool_choice,
				system: turn.system,
				tools: turn.tools,
				max_tokens: 4096,
			});
			expect(requests[2]?.messages).toEqual(
				expect.arrayContaining([expect.objectContaining({ role: "system", output_config: { effort: reasoning } })]),
			);
			const refused = await streamSimple(adaptive, fork, { ...options, toolChoice: "none" }).result();
			expect(refused).toMatchObject({
				stopReason: "error",
				errorMessage: "Anthropic idle summary would change the cached prefix",
			});
			expect(requests).toHaveLength(3);
		},
	);

	it("warms an Anthropic-compatible proxy that asserts cache support", async () => {
		let requestBody: Record<string, unknown> | undefined;
		const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return jsonResponse({
				id: "msg_warm",
				type: "message",
				role: "assistant",
				content: [],
				model: nativeModel.id,
				stop_reason: "max_tokens",
				stop_sequence: null,
				usage: { input_tokens: 7, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			});
		});
		const gatewayModel = {
			...nativeModel,
			provider: "gateway",
			baseUrl: "https://gateway.example.test/anthropic",
			compat: { supportsLongCacheRetention: true },
		} as Model<"anthropic-messages">;

		const result = await warmPromptCache(gatewayModel, context, { apiKey: "test-key", fetch });

		expect(fetch).toHaveBeenCalledOnce();
		expect(requestBody).toMatchObject({ max_tokens: 0, model: nativeModel.id });
		expect(JSON.stringify(requestBody)).toContain('"cache_control"');
		expect(result).toEqual({
			supported: true,
			usage: { input: 7, output: 0, cacheRead: 0, cacheWrite: 0 },
			usageRaw: { input_tokens: 7, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
		});
	});

	it("returns unsupported without sending a request for non-native Anthropic lanes that do not opt in", async () => {
		const fetch = vi.fn();
		const gatewayModel = {
			...nativeModel,
			provider: "gateway",
			baseUrl: "https://gateway.example.test/anthropic",
		} as Model<"anthropic-messages">;
		const optedOutGatewayModel = {
			...gatewayModel,
			compat: { supportsLongCacheRetention: false },
		} as Model<"anthropic-messages">;
		const nonAnthropicModel = {
			...gatewayModel,
			api: "openai-completions",
		} as unknown as Model<"openai-completions">;

		await expect(warmPromptCache(gatewayModel, context, { apiKey: "test-key", fetch })).resolves.toEqual({
			supported: false,
		});
		await expect(warmPromptCache(optedOutGatewayModel, context, { apiKey: "test-key", fetch })).resolves.toEqual({
			supported: false,
		});
		await expect(warmPromptCache(nonAnthropicModel, context, { apiKey: "test-key", fetch })).resolves.toEqual({
			supported: false,
		});
		expect(fetch).not.toHaveBeenCalled();
	});
});
