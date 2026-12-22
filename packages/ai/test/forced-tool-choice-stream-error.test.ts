import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stream } from "../src/compat.ts";
import type { Model } from "../src/types.ts";
import {
	clearForcedToolChoiceRefusals,
	FORCED_TOOL_CHOICE_STREAM_ERROR_DIAGNOSTIC,
	hasForcedToolChoiceStreamError,
	hasRefusedForcedToolChoice,
	rememberForcedToolChoiceRefusal,
} from "../src/utils/tool-choice-fallback.ts";

const FORCED_COMPLETIONS_TODO = { type: "function", function: { name: "todo" } } as const;
const FORCED_RESPONSES_TODO = { type: "function", name: "todo" } as const;
const FORCED_ANTHROPIC_TODO = { type: "tool", name: "todo" } as const;

const UPSTREAM_ERROR_EVENT = JSON.stringify({
	error: {
		message: "The provider failed to complete the request.",
		type: "server_error",
		param: null,
		code: "upstream_server_error",
	},
});

const TODO_TOOLS = [{ name: "todo", description: "Todo", parameters: Type.Object({ op: Type.String() }) }];

function completionsTextChunk(content: string): string {
	return JSON.stringify({
		id: "chatcmpl-9386",
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta: { content }, finish_reason: null }],
	});
}

function completionsToolCallChunk(): string {
	return JSON.stringify({
		id: "chatcmpl-9386-tool",
		object: "chat.completion.chunk",
		choices: [
			{
				index: 0,
				delta: {
					tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "todo", arguments: "{}" } }],
				},
				finish_reason: null,
			},
		],
	});
}

function writeSse(response: ServerResponse, frames: readonly string[]): void {
	response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	for (const frame of frames) {
		response.write(frame.includes("\n") ? `${frame}\n\n` : `data: ${frame}\n\n`);
	}
	response.end();
}

async function startServer(handler: (response: ServerResponse) => void): Promise<{
	readonly baseUrl: string;
	readonly close: () => Promise<void>;
}> {
	const server: Server = createServer((_req, res) => handler(res));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		baseUrl: `http://127.0.0.1:${port}/v1`,
		close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
	};
}

function makeCompletionsModel(baseUrl: string): Model<"openai-completions"> {
	return {
		id: "antigravity-acp/gemini-helium",
		name: "Gemini Helium",
		api: "openai-completions",
		provider: "opencodex",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
	};
}

function makeResponsesModel(baseUrl: string): Model<"openai-responses"> {
	return {
		id: "gateway-responses-model",
		name: "Gateway Responses",
		api: "openai-responses",
		provider: "opencodex",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
	};
}

function makeAnthropicModel(baseUrl: string): Model<"anthropic-messages"> {
	return {
		id: "claude-opus-5",
		name: "Claude Opus 5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	};
}

function userContext() {
	return {
		messages: [{ role: "user" as const, content: "Write a sentence.", timestamp: Date.now() }],
		tools: TODO_TOOLS,
	};
}

// senpi#9386
describe("forced tool_choice post-content stream error diagnostics (senpi#9386)", () => {
	const closers: Array<() => Promise<void>> = [];

	beforeEach(() => clearForcedToolChoiceRefusals());

	afterEach(async () => {
		clearForcedToolChoiceRefusals();
		while (closers.length > 0) await closers.pop()?.();
	});

	it("marks forced_tool_choice_stream_error on openai-completions after text and an upstream server error", async () => {
		const server = await startServer((res) =>
			writeSse(res, [completionsTextChunk("Full text answer."), UPSTREAM_ERROR_EVENT]),
		);
		closers.push(server.close);

		const message = await stream(makeCompletionsModel(server.baseUrl), userContext(), {
			apiKey: "test",
			toolChoice: FORCED_COMPLETIONS_TODO,
		}).result();

		expect(message.stopReason).toBe("error");
		expect(hasForcedToolChoiceStreamError(message)).toBe(true);
		expect(message.diagnostics?.map((d) => d.type)).toContain(FORCED_TOOL_CHOICE_STREAM_ERROR_DIAGNOSTIC);
	});

	it("does not mark unforced requests, tool-call streams, premature EOF, or rate/usage/auth SSE errors on openai-completions", async () => {
		const makeErrorEvent = (type: string, message: string) =>
			JSON.stringify({ error: { message, type, param: null, code: null } });
		const servers = await Promise.all([
			startServer((res) => writeSse(res, [completionsTextChunk("Unforced."), UPSTREAM_ERROR_EVENT])),
			startServer((res) => writeSse(res, [completionsToolCallChunk(), UPSTREAM_ERROR_EVENT])),
			startServer((res) => writeSse(res, [completionsTextChunk("Truncated without finish_reason.")])),
			startServer((res) =>
				writeSse(res, [completionsTextChunk("Text."), makeErrorEvent("rate_limit_error", "Rate limit exceeded")]),
			),
			startServer((res) =>
				writeSse(res, [
					completionsTextChunk("Text."),
					makeErrorEvent("usage_limit_error", "Monthly usage limit reached"),
				]),
			),
			startServer((res) =>
				writeSse(res, [completionsTextChunk("Text."), makeErrorEvent("authentication_error", "Invalid API key")]),
			),
		]);
		closers.push(...servers.map((s) => s.close));

		const results = await Promise.all([
			stream(makeCompletionsModel(servers[0].baseUrl), userContext(), { apiKey: "test" }).result(),
			...servers.slice(1).map((s) =>
				stream(makeCompletionsModel(s.baseUrl), userContext(), {
					apiKey: "test",
					toolChoice: FORCED_COMPLETIONS_TODO,
				}).result(),
			),
		]);

		expect(results.map((message) => hasForcedToolChoiceStreamError(message))).toEqual([
			false,
			false,
			false,
			false,
			false,
			false,
		]);
	});

	it("marks forced_tool_choice_stream_error on openai-responses after text and response.failed, but not on premature EOF", async () => {
		const textFrames = [
			`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } })}`,
			`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Streamed answer." })}`,
		];
		const failedFrame = `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "resp_1", status: "failed", error: { code: "upstream_server_error", message: "The provider failed to complete the request." } } })}`;
		const failedServer = await startServer((res) => writeSse(res, [...textFrames, failedFrame]));
		const eofServer = await startServer((res) => writeSse(res, textFrames));
		closers.push(failedServer.close, eofServer.close);

		const [failed, eof] = await Promise.all([
			stream(makeResponsesModel(failedServer.baseUrl), userContext(), {
				apiKey: "test",
				toolChoice: FORCED_RESPONSES_TODO,
			}).result(),
			stream(makeResponsesModel(eofServer.baseUrl), userContext(), {
				apiKey: "test",
				toolChoice: FORCED_RESPONSES_TODO,
			}).result(),
		]);

		expect(failed.stopReason).toBe("error");
		expect(hasForcedToolChoiceStreamError(failed)).toBe(true);
		expect(eof.stopReason).toBe("error");
		expect(hasForcedToolChoiceStreamError(eof)).toBe(false);
	});

	it("marks forced_tool_choice_stream_error on anthropic-messages after text and event: error, but not on premature EOF", async () => {
		const textFrames = [
			`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } })}`,
			`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
			`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Streamed answer." } })}`,
		];
		const errorFrame = `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: "The provider failed to complete the request." } })}`;
		const failedServer = await startServer((res) => writeSse(res, [...textFrames, errorFrame]));
		const eofServer = await startServer((res) => writeSse(res, textFrames));
		closers.push(failedServer.close, eofServer.close);

		const [failed, eof] = await Promise.all([
			stream(makeAnthropicModel(failedServer.baseUrl), userContext(), {
				apiKey: "test",
				toolChoice: FORCED_ANTHROPIC_TODO,
			}).result(),
			stream(makeAnthropicModel(eofServer.baseUrl), userContext(), {
				apiKey: "test",
				toolChoice: FORCED_ANTHROPIC_TODO,
			}).result(),
		]);

		expect(failed.stopReason).toBe("error");
		expect(hasForcedToolChoiceStreamError(failed)).toBe(true);
		expect(eof.stopReason).toBe("error");
		expect(hasForcedToolChoiceStreamError(eof)).toBe(false);
	});

	it("remembers a model via rememberForcedToolChoiceRefusal", () => {
		const target = makeCompletionsModel("http://127.0.0.1:9999/v1");
		expect(hasRefusedForcedToolChoice(target)).toBe(false);
		rememberForcedToolChoiceRefusal(target);
		expect(hasRefusedForcedToolChoice(target)).toBe(true);
	});
});
