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

const FORCED_TODO = { type: "function", function: { name: "todo" } } as const;
const UPSTREAM_ERROR_EVENT = JSON.stringify({
	error: {
		message: "The provider failed to complete the request.",
		type: "server_error",
		param: null,
		code: "upstream_server_error",
	},
});

function textChunk(content: string): string {
	return JSON.stringify({
		id: "chatcmpl-9386",
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta: { content }, finish_reason: null }],
	});
}

function toolCallChunk(): string {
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

function writeSse(response: ServerResponse, payloads: readonly string[]): void {
	response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	for (const payload of payloads) {
		response.write(`data: ${payload}\n\n`);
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

function makeModel(baseUrl: string): Model<"openai-completions"> {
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

// senpi#9386
describe("openai-completions forced tool_choice post-content stream error diagnostic (senpi#9386)", () => {
	const closers: Array<() => Promise<void>> = [];

	beforeEach(() => clearForcedToolChoiceRefusals());

	afterEach(async () => {
		clearForcedToolChoiceRefusals();
		while (closers.length > 0) await closers.pop()?.();
	});

	it("marks forced_tool_choice_stream_error when a forced request streams text then ends with a provider error", async () => {
		const server = await startServer((res) => writeSse(res, [textChunk("Full text answer."), UPSTREAM_ERROR_EVENT]));
		closers.push(server.close);
		const model = makeModel(server.baseUrl);

		const message = await stream(
			model,
			{
				messages: [{ role: "user", content: "Write a sentence.", timestamp: Date.now() }],
				tools: [{ name: "todo", description: "Todo", parameters: Type.Object({ op: Type.String() }) }],
			},
			{ apiKey: "test", toolChoice: FORCED_TODO },
		).result();

		expect(message.stopReason).toBe("error");
		expect(hasForcedToolChoiceStreamError(message)).toBe(true);
		expect(message.diagnostics?.map((d) => d.type)).toContain(FORCED_TOOL_CHOICE_STREAM_ERROR_DIAGNOSTIC);
	});

	it("does not mark unforced requests, streams with a tool call, or premature EOF truncations", async () => {
		const unforcedServer = await startServer((res) => writeSse(res, [textChunk("Unforced."), UPSTREAM_ERROR_EVENT]));
		const toolCallServer = await startServer((res) => writeSse(res, [toolCallChunk(), UPSTREAM_ERROR_EVENT]));
		const eofServer = await startServer((res) => writeSse(res, [textChunk("Truncated without finish_reason.")]));
		closers.push(unforcedServer.close, toolCallServer.close, eofServer.close);

		const todoTools = [{ name: "todo", description: "Todo", parameters: Type.Object({ op: Type.String() }) }];
		const ctx = {
			messages: [{ role: "user" as const, content: "Write a sentence.", timestamp: Date.now() }],
			tools: todoTools,
		};

		const unforced = await stream(makeModel(unforcedServer.baseUrl), ctx, { apiKey: "test" }).result();
		const withTool = await stream(makeModel(toolCallServer.baseUrl), ctx, {
			apiKey: "test",
			toolChoice: FORCED_TODO,
		}).result();
		const eof = await stream(makeModel(eofServer.baseUrl), ctx, {
			apiKey: "test",
			toolChoice: FORCED_TODO,
		}).result();

		expect(hasForcedToolChoiceStreamError(unforced)).toBe(false);
		expect(hasForcedToolChoiceStreamError(withTool)).toBe(false);
		expect(hasForcedToolChoiceStreamError(eof)).toBe(false);
	});

	it("remembers a model via rememberForcedToolChoiceRefusal", () => {
		const target = makeModel("http://127.0.0.1:9999/v1");
		expect(hasRefusedForcedToolChoice(target)).toBe(false);
		rememberForcedToolChoiceRefusal(target);
		expect(hasRefusedForcedToolChoice(target)).toBe(true);
	});
});
