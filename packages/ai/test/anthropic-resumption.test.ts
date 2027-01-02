/**
 * Resumable Messages (`resumption-2026-10-08`): a response paused with a token continues in the same assistant
 * message. https://platform.claude.com/docs/en/build-with-claude/resumption
 */
import Anthropic from "@anthropic-ai/sdk";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { type AnthropicOptions, stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { normalizeContext } from "../src/compat.ts";
import type { AssistantMessageEvent, Context, Model, Tool } from "../src/types.ts";

type SseData = { type: string; [key: string]: unknown };
type Payload = {
	messages: Array<{ role: string; content: unknown }>;
	tools?: Array<{ name: string; strict?: boolean }>;
	betas?: string[];
	resumption?: { type: string; token?: string };
	[key: string]: unknown;
};

function claude(id: string): Model<"anthropic-messages"> {
	return {
		id,
		name: id,
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		compat: { supportsStrictTools: true },
	};
}

function resumable(id: string): Model<"anthropic-messages"> {
	const model = claude(id);
	return { ...model, compat: { ...model.compat, supportsResumption: true } };
}

const context: Context = { messages: [{ role: "user", content: "Write the guide", timestamp: 1 }] };

function sse(events: readonly SseData[]): Response {
	const body = events.map((data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function start(input: number, container?: string): SseData {
	return {
		type: "message_start",
		message: {
			id: `msg_${input}`,
			model: "claude-opus-5-6",
			container: container ? { id: container } : null,
			usage: { input_tokens: input, output_tokens: 0, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 },
		},
	};
}

function open(index: number, content_block: Record<string, unknown>): SseData {
	return { type: "content_block_start", index, content_block };
}

function delta(index: number, value: Record<string, unknown>, replayed = false): SseData {
	return { type: "content_block_delta", index, replayed, delta: value };
}

function close(index: number, incomplete = false): SseData {
	return { type: "content_block_stop", index, ...(incomplete ? { incomplete } : {}) };
}

function end(stop_reason: string, output_tokens: number, token?: string): SseData[] {
	const resumption = token ? { type: "available", token } : { type: "unavailable" };
	const paused = ["max_tokens", "server_timeout", "pause_turn"].includes(stop_reason);
	return [
		{
			type: "message_delta",
			delta: { stop_reason, stop_details: paused ? { type: stop_reason, resumption } : null },
			usage: { output_tokens },
		},
		{ type: "message_stop" },
	];
}

const text = (value: string) => ({ type: "text_delta", text: value });
const json = (value: string) => ({ type: "input_json_delta", partial_json: value });
const thinkingBlock = [
	open(0, { type: "thinking", thinking: "", signature: "" }),
	delta(0, { type: "thinking_delta", thinking: "Plan" }),
	delta(0, { type: "signature_delta", signature: "sig" }),
	close(0),
];

async function run(responses: Array<readonly SseData[] | Error>, options: AnthropicOptions = {}) {
	const payloads: Payload[] = [];
	const client = {
		beta: {
			messages: {
				create: (params: Payload) => ({
					asResponse: async () => {
						payloads.push(structuredClone(params));
						const response = responses[payloads.length - 1];
						if (response instanceof Error) throw response;
						return sse(response);
					},
				}),
			},
		},
	} as unknown as Anthropic;
	const events: AssistantMessageEvent[] = [];
	const stream = streamAnthropic(resumable("claude-opus-5-6"), normalizeContext(context), {
		client,
		...options,
	});
	for await (const event of stream) events.push(event);
	return { message: await stream.result(), payloads, events };
}

async function payloadFor(
	model: Model<"anthropic-messages">,
	options: AnthropicOptions = {},
	tools?: Tool[],
): Promise<Payload> {
	let payload: Payload | undefined;
	await streamAnthropic(model, normalizeContext({ ...context, tools }), {
		client: {
			beta: { messages: { create: () => ({ asResponse: async () => sse([start(1), ...end("end_turn", 1)]) }) } },
		} as unknown as Anthropic,
		...options,
		onPayload: (params) => {
			payload = params as Payload;
		},
	}).result();
	if (!payload) throw new Error("no request was built");
	return payload;
}

describe("Anthropic Resumable Messages", () => {
	it("finishes a text block that max_tokens cut, without repeating its output", async () => {
		const { message, payloads, events } = await run([
			[
				start(10),
				...thinkingBlock,
				open(1, { type: "text", text: "" }),
				delta(1, text("An ind")),
				close(1, true),
				...end("max_tokens", 50, "token-1"),
			],
			[
				start(30),
				open(0, { type: "text", text: "" }),
				delta(0, text("An ind"), true),
				delta(0, text("ex speeds up")),
				close(0),
				open(1, { type: "text", text: "" }),
				delta(1, text("Done.")),
				close(1),
				...end("end_turn", 7),
			],
		]);

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "Plan", thinkingSignature: "sig" },
			{ type: "text", text: "An index speeds up" },
			{ type: "text", text: "Done." },
		]);
		const textEvents = events.flatMap((event) =>
			event.type === "text_delta" || event.type === "text_start" || event.type === "text_end"
				? [[event.type, event.contentIndex, event.type === "text_delta" ? event.delta : undefined]]
				: [],
		);
		expect(textEvents).toEqual([
			["text_start", 1, undefined],
			["text_delta", 1, "An ind"],
			["text_delta", 1, "ex speeds up"],
			["text_end", 1, undefined],
			["text_start", 2, undefined],
			["text_delta", 2, "Done."],
			["text_end", 2, undefined],
		]);

		expect(payloads).toHaveLength(2);
		const [first, resuming] = payloads;
		expect(first.betas).toContain("resumption-2026-10-08");
		expect(first.resumption).toEqual({ type: "enabled" });
		expect(resuming).toEqual({
			...first,
			messages: [
				...first.messages,
				{ role: "assistant", content: [{ type: "thinking", thinking: "Plan", signature: "sig" }] },
			],
			resumption: { type: "enabled", token: "token-1" },
		});

		expect(message.usage).toMatchObject({ input: 40, output: 57, cacheRead: 200, totalTokens: 297 });
		expect(message.usage.contextUsage).toEqual({ input: 130, output: 7 });
	});

	it("completes a tool call that was cut inside its arguments", async () => {
		const call = { type: "tool_use", id: "toolu_1", name: "write", input: {} };
		const { message, payloads } = await run([
			[start(10), open(0, call), delta(0, json('{"path":"a')), close(0, true), ...end("server_timeout", 5, "t")],
			[
				start(20),
				open(0, call),
				delta(0, json('{"path":"a'), true),
				delta(0, json('.md"}')),
				close(0),
				...end("tool_use", 4),
			],
		]);

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toEqual([
			{ type: "toolCall", id: "toolu_1", name: "write", arguments: { path: "a.md" } },
		]);
		expect(payloads[1].messages).toEqual(payloads[0].messages);
	});

	it("resumes pause_turn with the server tool call and the container it returned", async () => {
		const search = { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} };
		const { message, payloads } = await run([
			[
				start(10, "container_1"),
				open(0, search),
				delta(0, json('{"query":"x"}')),
				close(0),
				...end("pause_turn", 5, "t"),
			],
			[start(20), open(0, { type: "text", text: "" }), delta(0, text("Found")), close(0), ...end("end_turn", 4)],
		]);

		expect(payloads[1].container).toBe("container_1");
		expect(payloads[1].messages.at(-1)).toEqual({
			role: "assistant",
			content: [{ ...search, input: { query: "x" } }],
		});
		expect(message.stopReason).toBe("stop");
		expect(message.content.map((block) => block.type)).toEqual(["providerNative", "text"]);
	});

	it("sends a redacted block once although the resuming response streams it again", async () => {
		const { message } = await run([
			[
				start(10),
				open(0, { type: "redacted_thinking", data: "part" }),
				close(0, true),
				...end("max_tokens", 5, "t"),
			],
			[start(20), open(0, { type: "redacted_thinking", data: "whole" }), close(0), ...end("end_turn", 4)],
		]);

		expect(message.content).toEqual([expect.objectContaining({ redacted: true, thinkingSignature: "whole" })]);
	});

	it("ends with the paused response when the resuming request is refused", async () => {
		const refused = Anthropic.APIError.generate(
			400,
			{ type: "error", error: { type: "invalid_request_error", message: "resumption_token_unusable" } },
			undefined,
			new Headers(),
		);
		const { message, events } = await run([
			[
				start(10),
				open(0, { type: "text", text: "" }),
				delta(0, text("Half")),
				close(0, true),
				...end("max_tokens", 5, "t"),
			],
			refused,
		]);

		expect(message.stopReason).toBe("length");
		expect(message.content).toEqual([{ type: "text", text: "Half" }]);
		expect(message.usage).toMatchObject({ input: 10, output: 5 });
		expect(message.diagnostics).toEqual([expect.objectContaining({ type: "anthropic_resumption_failed" })]);
		expect(events.filter((event) => event.type === "text_end")).toHaveLength(1);
	});

	it("stops at the resume limit and at a stop with no token", async () => {
		const paused = (index: number) => [
			start(10),
			open(0, { type: "text", text: "" }),
			...Array.from({ length: index }, () => delta(0, text("a"), true)),
			delta(0, text("a")),
			close(0, true),
			...end("max_tokens", 1, `t${index}`),
		];
		const limited = await run([paused(0), paused(1), paused(2)], { maxResumes: 2 });
		expect(limited.payloads.map((payload) => payload.resumption?.token)).toEqual([undefined, "t0", "t1"]);
		expect(limited.message).toMatchObject({ stopReason: "length", content: [{ type: "text", text: "aaa" }] });

		const unavailable = await run([[start(10), ...end("server_timeout", 1)]]);
		expect(unavailable.payloads).toHaveLength(1);
		expect(unavailable.message.stopReason).toBe("length");
	});

	it("asks for resumption only where the endpoint and the caller allow it", async () => {
		const model = resumable("claude-opus-5-6");
		const proxy = "https://proxy.example.com";
		expect((await payloadFor(model)).resumption).toEqual({ type: "enabled" });
		expect((await payloadFor({ ...model, baseUrl: proxy })).resumption).toBeDefined();
		for (const payload of [
			await payloadFor(claude("claude-opus-5-6")),
			await payloadFor({ ...claude("claude-opus-5-6"), baseUrl: proxy }),
			await payloadFor(model, { maxTokens: 100 }),
			await payloadFor(model, { maxResumes: 0 }),
			await payloadFor(model, { refusalFallbacks: "default" }),
			await payloadFor(model, { headers: { "anthropic-beta": null } }),
		]) {
			expect(payload.resumption).toBeUndefined();
			expect(payload.betas ?? []).not.toContain("resumption-2026-10-08");
		}
	});

	it("keeps preferred strict tools only where strict costs no resumption", async () => {
		const tool = (name: string, strict: "prefer" | "require"): Tool => ({
			name,
			description: name,
			parameters: Type.Object({ path: Type.String() }, { additionalProperties: false }),
			constrainedSampling: { type: "json_schema", strict },
		});
		const strictNames = async (model: Model<"anthropic-messages">, options?: AnthropicOptions) =>
			(await payloadFor(model, options, [tool("read", "prefer"), tool("submit", "require")])).tools
				?.filter((sent) => sent.strict)
				.map((sent) => sent.name);
		const opus = resumable("claude-opus-5-6");

		expect(await strictNames(opus)).toEqual(["submit"]);
		// A capped request cannot resume, but shares the session's cached tool prefix.
		expect(await strictNames(opus, { maxTokens: 100 })).toEqual(["submit"]);
		expect(await strictNames(resumable("claude-haiku-4-5"))).toEqual(["read", "submit"]);
		// With the setting unset, a request is the one senpi always sent.
		expect(await strictNames(claude("claude-opus-5-6"))).toEqual(["read", "submit"]);
	});
});
