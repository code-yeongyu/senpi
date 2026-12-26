import { beforeEach, describe, expect, it, vi } from "vitest";
import { getModel } from "../src/compat.ts";
import { streamAnthropic } from "../src/providers/anthropic.ts";
import type { Context, Model } from "../src/types.ts";
import { clearForcedToolChoiceRefusals } from "../src/utils/tool-choice-fallback.ts";

import { normalizeContext } from "../src/utils/transcript.ts";

interface AnthropicToolChoicePayload {
	tools?: unknown[];
	tool_choice?: unknown;
}

interface AnthropicMockState {
	createParams: AnthropicToolChoicePayload | undefined;
	createCalls: AnthropicToolChoicePayload[];
	createErrors: Error[];
	/**
	 * SSE frames for the next responses, in call order; the default answer when empty (senpi#8636). A gate
	 * step holds the stream until it settles, as a gateway waits upstream before the first content.
	 */
	sseScripts: Array<Array<string | { readonly gate: Promise<void> }>>;
}

const mockState = vi.hoisted<AnthropicMockState>(() => ({
	createParams: undefined,
	createCalls: [],
	createErrors: [],
	sseScripts: [],
}));

vi.mock("@anthropic-ai/sdk", () => {
	function createSseResponse(): Response {
		const script = mockState.sseScripts.shift();
		if (script) {
			// One network chunk per frame, as a keepalive gateway flushes them.
			const encoder = new TextEncoder();
			const steps = script[Symbol.iterator]();
			const chunks = new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						for (let step = steps.next(); !step.done; step = steps.next()) {
							if (typeof step.value !== "string") {
								await step.value.gate;
								continue;
							}
							controller.enqueue(encoder.encode(`${step.value}\n`));
							return;
						}
						controller.close();
					},
				},
				{ highWaterMark: 0 },
			);
			return new Response(chunks, { status: 200, headers: { "content-type": "text/event-stream" } });
		}
		const body = [
			`event: message_start\ndata: ${JSON.stringify({
				type: "message_start",
				message: {
					id: "msg_test",
					usage: { input_tokens: 10, output_tokens: 0 },
				},
			})}\n`,
			`event: message_delta\ndata: ${JSON.stringify({
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
				usage: { output_tokens: 5 },
			})}\n`,
			`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n`,
		].join("\n");

		return new Response(body, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	}

	class FakeAnthropic {
		private readonly create = (params: AnthropicToolChoicePayload) => {
			mockState.createParams = params;
			mockState.createCalls.push(params);
			const createError = mockState.createErrors.shift();
			return {
				asResponse: async () => {
					if (createError) throw createError;
					return createSseResponse();
				},
			};
		};
		beta = { messages: { create: this.create } };
		messages = { create: this.create };
	}

	return { default: FakeAnthropic };
});

const context: Context = {
	messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
	tools: [
		{
			name: "get_weather",
			description: "Get the weather",
			parameters: {
				type: "object",
				properties: {
					city: { type: "string" },
				},
				required: ["city"],
			},
		},
	],
};

// Models with upstream native tool changes (decisions.md L2d) also declare upstream's stable
// deferred placeholder; the caller's tools are every declaration except that placeholder.
const DEFERRED_TOOL_PLACEHOLDER_NAME = "__pi_deferred_placeholder__";

function callerToolNames(payload: AnthropicToolChoicePayload): unknown[] {
	return (payload.tools ?? [])
		.map((tool) => (typeof tool === "object" && tool !== null && "name" in tool ? tool.name : tool))
		.filter((name) => name !== DEFERRED_TOOL_PLACEHOLDER_NAME);
}

function withPayloadCapture(model: Model<"anthropic-messages">): Model<"anthropic-messages"> {
	return { ...model, baseUrl: "http://127.0.0.1:9" };
}

class HttpStatusError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

async function capturePayload(
	model: Model<"anthropic-messages">,
	toolChoice: "auto" | "any" | "none" | { type: "tool"; name: string },
): Promise<AnthropicToolChoicePayload> {
	const stream = streamAnthropic(withPayloadCapture(model), normalizeContext(context), {
		apiKey: "fake-key",
		toolChoice,
	});

	await stream.result();

	if (!mockState.createParams) {
		throw new Error("Expected payload to be captured before request completion");
	}

	return mockState.createParams;
}

describe("Anthropic tool_choice compatibility", () => {
	beforeEach(() => {
		clearForcedToolChoiceRefusals();
		mockState.createParams = undefined;
		mockState.createCalls.length = 0;
		mockState.createErrors.length = 0;
		mockState.sseScripts.length = 0;
	});

	it("omits forced any tool_choice for Claude Fable while preserving tools", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-fable-5"), "any");

		expect(callerToolNames(payload)).toEqual(["get_weather"]);
		expect(payload.tool_choice).toBeUndefined();
	});

	it("omits forced named tool_choice for Claude Fable while preserving tools", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-fable-5"), {
			type: "tool",
			name: "get_weather",
		});

		expect(callerToolNames(payload)).toEqual(["get_weather"]);
		expect(payload.tool_choice).toBeUndefined();
	});

	it("keeps auto tool_choice for Claude Fable", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-fable-5"), "auto");

		expect(callerToolNames(payload)).toEqual(["get_weather"]);
		expect(payload.tool_choice).toEqual({ type: "auto" });
	});

	it("omits forced any tool_choice for Claude Opus 5.5 while preserving tools", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-opus-5-5"), "any");

		expect(callerToolNames(payload)).toEqual(["get_weather"]);
		expect(payload.tool_choice).toBeUndefined();
	});

	it.each(["claude-opus-5-5", "claude-opus-5-6", "claude-opus-5.6", "claude-sonnet-5-6"])(
		"omits forced named tool_choice for a gateway %s row with no compat",
		async (id) => {
			const model: Model<"anthropic-messages"> = {
				...getModel("anthropic", "claude-opus-5-5"),
				id,
				provider: "custom-gateway",
				compat: undefined,
			};

			const payload = await capturePayload(model, { type: "tool", name: "get_weather" });

			expect(callerToolNames(payload)).toEqual(["get_weather"]);
			expect(payload.tool_choice).toBeUndefined();
		},
	);

	it("keeps auto tool_choice for Claude Opus 5.5", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-opus-5-5"), "auto");

		expect(callerToolNames(payload)).toEqual(["get_weather"]);
		expect(payload.tool_choice).toEqual({ type: "auto" });
	});

	it("keeps forced named tool_choice for Claude Opus 5", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-opus-5"), "any");

		expect(callerToolNames(payload)).toEqual(["get_weather"]);
		expect(payload.tool_choice).toEqual({ type: "any" });
	});

	it("keeps forced named tool_choice for Claude Sonnet 4.6", async () => {
		const payload = await capturePayload(getModel("anthropic", "claude-sonnet-4-6"), {
			type: "tool",
			name: "get_weather",
		});

		expect(callerToolNames(payload)).toEqual(["get_weather"]);
		expect(payload.tool_choice).toEqual({ type: "tool", name: "get_weather" });
	});

	it("retries forced named tool_choice 400 once without tool_choice", async () => {
		mockState.createErrors.push(
			new HttpStatusError(400, "tool_choice forces tool use is not compatible with this model"),
		);

		const response = await streamAnthropic(
			withPayloadCapture(getModel("anthropic", "claude-sonnet-4-6")),
			normalizeContext(context),
			{
				apiKey: "fake-key",
				toolChoice: { type: "tool", name: "get_weather" },
			},
		).result();

		expect(response.stopReason).toBe("stop");
		expect(mockState.createCalls).toHaveLength(2);
		expect(mockState.createCalls[0]?.tool_choice).toEqual({ type: "tool", name: "get_weather" });
		expect(mockState.createCalls[1]?.tool_choice).toBeUndefined();
	});

	it("retries without tool_choice when extended thinking rejects the forced choice", async () => {
		mockState.createErrors.push(
			new HttpStatusError(400, "Thinking may not be enabled when tool_choice forces tool use."),
		);

		const response = await streamAnthropic(
			withPayloadCapture(getModel("anthropic", "claude-sonnet-4-6")),
			normalizeContext(context),
			{
				apiKey: "fake-key",
				toolChoice: { type: "tool", name: "get_weather" },
			},
		).result();

		expect(response.stopReason).toBe("stop");
		expect(mockState.createCalls).toHaveLength(2);
		expect(mockState.createCalls[1]?.tool_choice).toBeUndefined();
	});

	it("remembers an unconditional refusal for the model but not one that blames thinking (senpi#2218)", async () => {
		const forceWeather = (model: Model<"anthropic-messages">) =>
			streamAnthropic(withPayloadCapture(model), normalizeContext(context), {
				apiKey: "fake-key",
				toolChoice: { type: "tool", name: "get_weather" },
			}).result();
		const sonnet = getModel("anthropic", "claude-sonnet-4-6");
		const opus = getModel("anthropic", "claude-opus-5");

		mockState.createErrors.push(
			new HttpStatusError(400, "tool_choice forces tool use is not compatible with this model"),
		);
		await forceWeather(sonnet);
		mockState.createErrors.push(
			new HttpStatusError(400, "Thinking may not be enabled when tool_choice forces tool use."),
		);
		await forceWeather(opus);
		await forceWeather(sonnet);
		await forceWeather(opus);

		expect(mockState.createCalls.map((call) => call.tool_choice)).toEqual([
			{ type: "tool", name: "get_weather" },
			undefined,
			{ type: "tool", name: "get_weather" },
			undefined,
			undefined,
			{ type: "tool", name: "get_weather" },
		]);
	});

	it("omits forced tool_choice when compat.supportsForcedToolChoice is false regardless of model id", async () => {
		const model: Model<"anthropic-messages"> = {
			...getModel("anthropic", "claude-sonnet-4-6"),
			compat: { supportsForcedToolChoice: false },
		};

		const payload = await capturePayload(model, {
			type: "tool",
			name: "get_weather",
		});

		expect(callerToolNames(payload)).toEqual(["get_weather"]);
		expect(payload.tool_choice).toBeUndefined();
	});

	it("omits auto tool_choice when compat.supportsToolChoice is false", async () => {
		const model: Model<"anthropic-messages"> = {
			...getModel("anthropic", "claude-sonnet-4-6"),
			compat: { supportsToolChoice: false },
		};

		const payload = await capturePayload(model, "auto");

		expect(callerToolNames(payload)).toEqual(["get_weather"]);
		expect(payload.tool_choice).toBeUndefined();
	});
});

describe("Anthropic forced tool_choice refused inside a 200 stream (senpi#8636)", () => {
	const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n`;
	const messageStart = frame("message_start", {
		type: "message_start",
		message: { id: "msg_keepalive", usage: { input_tokens: 10, output_tokens: 0 } },
	});
	const ping = frame("ping", { type: "ping" });
	// The refusal opencode-go relays from an auto-only upstream (senpi#8636).
	const refusal = frame("error", {
		type: "error",
		error: {
			type: "invalid_request_error",
			message:
				'only `"auto"` is supported for `tool_choice`. `"none"`, `"required"`, and named function choices are not currently supported',
		},
	});
	const textStart = frame("content_block_start", {
		type: "content_block_start",
		index: 0,
		content_block: { type: "text", text: "" },
	});
	// A Messages endpoint behind a keepalive gateway, as in the report.
	const gatewayModel: Model<"anthropic-messages"> = {
		id: "gateway-claude",
		name: "Gateway Claude",
		api: "anthropic-messages",
		provider: "custom-gateway",
		baseUrl: "http://127.0.0.1:9",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100000,
		maxTokens: 4096,
	};
	const request = (toolChoice: "auto" | { type: "tool"; name: string } = { type: "tool", name: "get_weather" }) =>
		streamAnthropic(gatewayModel, normalizeContext(context), {
			apiKey: "fake-key",
			toolChoice,
		}).result();

	beforeEach(() => {
		clearForcedToolChoiceRefusals();
		mockState.createCalls.length = 0;
		mockState.createErrors.length = 0;
		mockState.sseScripts.length = 0;
	});

	it("#given a ping and then an in-band refusal of the forced choice #when the forced request streams #then it is retried once without tool_choice, completes, and the model is remembered", async () => {
		mockState.sseScripts.push([messageStart, ping, refusal]);

		const first = await request();
		const second = await request();

		expect(first.stopReason).toBe("stop");
		expect(second.stopReason).toBe("stop");
		expect(mockState.createCalls.map((call) => call.tool_choice)).toEqual([
			{ type: "tool", name: "get_weather" },
			undefined,
			undefined,
		]);
	});

	it("#given the refusal arrives after a content block started #when the forced request streams #then the turn fails with no retry", async () => {
		mockState.sseScripts.push([messageStart, textStart, refusal]);

		const response = await request();

		expect(response.stopReason).toBe("error");
		expect(mockState.createCalls.map((call) => call.tool_choice)).toEqual([{ type: "tool", name: "get_weather" }]);
	});

	it("#given keepalive frames while the gateway waits before content #when a forced and an auto request stream #then the frames report transport activity during the wait, each chunk exactly once", async () => {
		const tail = [
			textStart,
			frame("content_block_delta", {
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: "hi" },
			}),
			frame("content_block_stop", { type: "content_block_stop", index: 0 }),
			frame("message_delta", {
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
				usage: { output_tokens: 1 },
			}),
			frame("message_stop", { type: "message_stop" }),
		];
		const keepalive = [messageStart, ping, ": keepalive\n"];
		const activityFor = async (toolChoice: "auto" | { type: "tool"; name: string }) => {
			let activity = 0;
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			// The gateway holds the content until the agent has seen the keepalive frames as activity.
			mockState.sseScripts.push([...keepalive, { gate }, ...tail]);
			const turn = streamAnthropic(gatewayModel, normalizeContext(context), {
				apiKey: "fake-key",
				toolChoice,
				onTransportActivity: () => {
					activity += 1;
					if (activity === keepalive.length) release();
				},
			}).result();
			let breaker: ReturnType<typeof setTimeout> | undefined;
			const stalled = new Promise<never>((_, reject) => {
				breaker = setTimeout(
					() => reject(new Error(`no transport activity before content: ${activity} of ${keepalive.length}`)),
					5_000,
				);
			});
			try {
				const result = await Promise.race([turn, stalled]);
				expect(result.stopReason).toBe("stop");
			} finally {
				clearTimeout(breaker);
			}
			return activity;
		};

		expect(await activityFor({ type: "tool", name: "get_weather" })).toBe(keepalive.length + tail.length);
		expect(await activityFor("auto")).toBe(keepalive.length + tail.length);
	});

	it("#given a request that forced no tool #when the stream refuses in-band #then it fails as before with no retry", async () => {
		mockState.sseScripts.push([messageStart, ping, refusal]);

		const response = await request("auto");

		expect(response.stopReason).toBe("error");
		expect(mockState.createCalls.map((call) => call.tool_choice)).toEqual([{ type: "auto" }]);
	});
});
