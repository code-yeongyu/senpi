import { createServer, type Server, type ServerResponse } from "node:http";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { getModel, streamSimple } from "../src/compat.ts";
import type { Context, Model } from "../src/types.ts";

const activeServers: Server[] = [];
const activeHandlers = new Set<Promise<void>>();

afterEach(async () => {
	await waitForHandlers();
	await Promise.all(
		activeServers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
	);
});

describe("OpenAI completions stream lifecycle", () => {
	it("keeps an actively streaming response alive beyond the request establishment timeout", async () => {
		const headersReceived = Promise.withResolvers<void>();
		const startProgress = Promise.withResolvers<void>();
		const baseUrl = await startServer((response) => streamThinkingResponse(response, startProgress.promise));
		const result = streamSimple(testModel(baseUrl), userContext(), {
			apiKey: "test",
			maxRetries: 0,
			timeoutMs: 250,
			onResponse: () => headersReceived.resolve(),
		}).result();
		await headersReceived.promise;
		startProgress.resolve();
		const response = await result;

		expect(response.stopReason).toBe("stop");
		expect(response.errorMessage).toBeUndefined();
		expect(response.content).toEqual([
			{ type: "thinking", thinking: "123456789101112", thinkingSignature: "reasoning_content" },
		]);
	});

	it("still times out when response headers never arrive", async () => {
		const requestReceived = Promise.withResolvers<void>();
		const releaseResponse = Promise.withResolvers<void>();
		const baseUrl = await startServer(async (response) => {
			requestReceived.resolve();
			await releaseResponse.promise;
			if (!response.destroyed) await streamThinkingResponse(response);
		});
		const result = streamSimple(testModel(baseUrl), userContext(), {
			apiKey: "test",
			timeoutMs: 40,
		}).result();
		await requestReceived.promise;
		const response = await result.finally(async () => {
			releaseResponse.resolve();
			await waitForHandlers();
		});

		expect(response.stopReason).toBe("error");
		expect(response.errorMessage).toMatch(/timed out|aborted/i);
	});

	it("rejects a real SSE transport EOF without finish_reason", async () => {
		const baseUrl = await startServer((response) => {
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.write(
				`data: ${JSON.stringify({
					id: "chatcmpl-truncated",
					choices: [{ index: 0, delta: { reasoning_content: "partial" }, finish_reason: null }],
				})}\n\n`,
			);
			response.end();
		});
		const response = await streamSimple(testModel(baseUrl), userContext(), {
			apiKey: "test",
			maxRetries: 0,
		}).result();

		expect(response.stopReason).toBe("error");
		expect(response.errorMessage).toBe("Stream ended without finish_reason");
		expect(response.content).toEqual([
			{ type: "thinking", thinking: "partial", thinkingSignature: "reasoning_content" },
		]);
	});

	it("ends each content block before starting the next block type", async () => {
		// Given
		const baseUrl = await startServer((response) =>
			writeDeltas(
				response,
				[
					{ reasoning_content: "thought" },
					{ content: "answer" },
					{
						tool_calls: [
							{
								index: 0,
								id: "call-1",
								type: "function",
								function: { name: "echo", arguments: '{"text":"ok"}' },
							},
						],
					},
				],
				"tool_calls",
			),
		);
		const context: Context = {
			messages: [{ role: "user", content: "Think, answer, then call echo", timestamp: Date.now() }],
			tools: [
				{
					name: "echo",
					description: "Echo text",
					parameters: Type.Object({ text: Type.String() }),
				},
			],
		};

		// When
		const response = streamSimple(testModel(baseUrl), context, { apiKey: "test", maxRetries: 0 });
		const eventTypes: string[] = [];
		for await (const event of response) eventTypes.push(event.type);

		// Then
		expect(eventTypes).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_end",
			"toolcall_start",
			"toolcall_delta",
			"toolcall_end",
			"done",
		]);
	});

	it.each([
		[
			"duplicated reasoning_content and reasoning",
			[
				{ reasoning_content: "Plan", reasoning: "Plan" },
				{ reasoning_content: " it", reasoning: " it" },
			],
			"reasoning_content",
		],
		[
			"reasoning beside reasoning_text",
			[
				{ reasoning: "Plan", reasoning_text: "other" },
				{ reasoning: " it", reasoning_text: "other" },
			],
			"reasoning",
		],
		["reasoning_text alone", [{ reasoning_text: "Plan" }, { reasoning_text: " it" }], "reasoning_text"],
		["an empty reasoning_content beside reasoning", [{ reasoning_content: "", reasoning: "Plan it" }], "reasoning"],
	])("takes a delta's thinking from its first non-empty reasoning field: %s", async (_label, deltas, field) => {
		const baseUrl = await startServer((response) => writeDeltas(response, deltas, "stop"));

		const message = await streamSimple(testModel(baseUrl), userContext(), { apiKey: "test", maxRetries: 0 }).result();

		expect(message.content).toEqual([{ type: "thinking", thinking: "Plan it", thinkingSignature: field }]);
	});

	it("publishes each tool-argument chunk's parsed prefix before the next chunk is read", async () => {
		// Given: arguments split mid-key, after a backslash, inside a surrogate pair and mid-literal
		const argumentChunks = [
			'{"pa',
			'th":"/repo/a',
			'.ts","edits":[{"old":"x\\',
			'"y","new":"한\ud83d',
			'\ude00"}],"dry":tr',
			"ue}",
		];
		const baseUrl = await startServer((response) =>
			writeDeltas(
				response,
				argumentChunks.map((chunk, index) => ({
					tool_calls: [
						index === 0
							? { index: 0, id: "call-1", type: "function", function: { name: "edit", arguments: chunk } }
							: { index: 0, function: { arguments: chunk } },
					],
				})),
				"tool_calls",
			),
		);
		const context: Context = {
			messages: [{ role: "user", content: "Edit the file", timestamp: Date.now() }],
			tools: [{ name: "edit", description: "Edit a file", parameters: Type.Object({ path: Type.String() }) }],
		};
		const argumentsBeforeChunk: unknown[] = [];

		// When
		const response = streamSimple(testModel(baseUrl), context, {
			apiKey: "test",
			maxRetries: 0,
			onProviderStreamEvent: () => {
				const start = response.queue[0];
				const block =
					start?.type === "start" ? start.partial.content.find((part) => part.type === "toolCall") : undefined;
				argumentsBeforeChunk.push(block === undefined ? undefined : structuredClone(block.arguments));
			},
		});
		const message = await response.result();

		// Then
		const complete = { path: "/repo/a.ts", edits: [{ old: 'x"y', new: "한😀" }], dry: true };
		expect(argumentsBeforeChunk).toEqual([
			undefined,
			{},
			{ path: "/repo/a" },
			{ path: "/repo/a.ts", edits: [{ old: "x" }] },
			{ path: "/repo/a.ts", edits: [{ old: 'x"y', new: "한\ud83d" }] },
			complete,
			complete,
		]);
		expect(message.content).toEqual([
			expect.objectContaining({ type: "toolCall", name: "edit", arguments: complete }),
		]);
	});
});

function userContext(): Context {
	return {
		messages: [{ role: "user", content: "Think for a while", timestamp: Date.now() }],
	};
}

function testModel(baseUrl: string): Model<"openai-completions"> {
	const model = getModel("openai", "gpt-4o-mini");
	if (model === undefined) throw new Error("Missing gpt-4o-mini test model");
	return { ...model, api: "openai-completions", provider: "test", baseUrl };
}

async function startServer(handle: (response: ServerResponse) => void | Promise<void>): Promise<string> {
	const server = createServer((_request, response) => {
		const handler = Promise.resolve()
			.then(() => handle(response))
			.catch((error: unknown) => {
				response.destroy(error instanceof Error ? error : new Error(String(error)));
			})
			.finally(() => activeHandlers.delete(handler));
		activeHandlers.add(handler);
	});
	activeServers.push(server);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("Expected TCP server address");
	return `http://127.0.0.1:${address.port}/v1`;
}

async function waitForHandlers(): Promise<void> {
	await Promise.all(activeHandlers);
}

function writeDeltas(response: ServerResponse, deltas: readonly object[], finishReason: string): void {
	response.writeHead(200, { "content-type": "text/event-stream" });
	const choices = [
		...deltas.map((delta) => ({ index: 0, delta, finish_reason: null })),
		{ index: 0, delta: {}, finish_reason: finishReason },
	];
	for (const choice of choices) {
		response.write(`data: ${JSON.stringify({ id: "chatcmpl-recorded", choices: [choice] })}\n\n`);
	}
	response.end("data: [DONE]\n\n");
}

async function streamThinkingResponse(
	response: ServerResponse,
	startProgress: Promise<void> = Promise.resolve(),
): Promise<void> {
	response.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache",
		connection: "keep-alive",
	});
	response.flushHeaders();
	await startProgress;
	for (let chunk = 1; chunk <= 12; chunk++) {
		response.write(
			`data: ${JSON.stringify({
				id: "chatcmpl-active-stream",
				choices: [{ index: 0, delta: { reasoning_content: String(chunk) }, finish_reason: null }],
			})}\n\n`,
		);
		await new Promise<void>((resolve) => setTimeout(resolve, 30));
	}
	response.write(
		`data: ${JSON.stringify({
			id: "chatcmpl-active-stream",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		})}\n\n`,
	);
	response.end("data: [DONE]\n\n");
}
