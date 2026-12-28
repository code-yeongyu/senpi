import * as partialJson from "partial-json";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StopReason } from "../src/api/devin-agent/gen/cascade_pb.ts";
import { stream as streamDevin } from "../src/api/devin-agent.ts";
import { stream as streamGoogleInteractions } from "../src/api/google-interactions.ts";
import { stream as streamMistral } from "../src/api/mistral-conversations.ts";
import { stream as streamCompletions } from "../src/api/openai-completions.ts";
import { stream as streamPiMessages } from "../src/api/pi-messages.ts";
import { StreamMessageProjection } from "../src/tool-call-middleware/stream-wrapper-shared.ts";
import type { Api, AssistantMessage, AssistantMessageEvent, FetchFunction, Model, ToolCall } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { parseStreamingJson } from "../src/utils/json-parse.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { CONTEXT, closeStubServers, collect, frame, MODEL, serveEdge, trailer } from "./devin-agent-stream-harness.ts";

const context = normalizeContext(CONTEXT);
const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function testModel<TApi extends Api>(api: TApi): Model<TApi> {
	return { ...MODEL, api, provider: "test", baseUrl: "https://provider.example.test/v1" } as unknown as Model<TApi>;
}

/** Answers with `events`; a cut connection then fails before the last one, which ends the call. */
function sse(events: readonly unknown[], cut: boolean): FetchFunction {
	const sent = cut ? events.slice(0, -1) : [...events, "[DONE]"];
	const body = sent.map((event) => `data: ${event === "[DONE]" ? event : JSON.stringify(event)}\n\n`).join("");
	const pulls = [
		(controller: ReadableStreamDefaultController<Uint8Array>) => controller.enqueue(new TextEncoder().encode(body)),
		(controller: ReadableStreamDefaultController<Uint8Array>) =>
			cut ? controller.error(new Error("connection reset")) : controller.close(),
	];
	return async () =>
		new Response(new ReadableStream({ pull: (controller) => pulls.shift()?.(controller) }, { highWaterMark: 0 }), {
			headers: { "content-type": "text/event-stream" },
		});
}

function chatChunks(deltas: readonly string[]): unknown[] {
	const choice = (delta: object, finish_reason: string | null) => ({
		id: "chat",
		choices: [{ index: 0, delta, finish_reason }],
	});
	return [
		...deltas.map((part, index) =>
			choice(
				{
					tool_calls: [
						{ index: 0, ...(index === 0 ? { id: "call-1" } : {}), function: { name: "write", arguments: part } },
					],
				},
				null,
			),
		),
		choice({}, "tool_calls"),
	];
}

async function runDevin(chunks: readonly string[], cut: boolean): Promise<AssistantMessageEvent[]> {
	const { baseUrl } = await serveEdge({
		chat: (_request, response) => {
			response.writeHead(200, { "content-type": "application/connect+proto" });
			for (const argumentsJson of chunks) {
				response.write(
					frame({ messageId: "m1", deltaToolCalls: [{ id: "call-1", name: "write", argumentsJson }] }),
				);
			}
			if (cut) return void response.end(trailer('{"error":{"code":"unavailable","message":"connection reset"}}'));
			response.write(frame({ messageId: "m1", stopReason: StopReason.FUNCTION_CALL }));
			response.end(trailer());
		},
	});
	return collect(streamDevin({ ...MODEL, baseUrl }, context, { apiKey: "session" } as never));
}

async function runTextToolCalls(deltas: readonly string[]): Promise<AssistantMessageEvent[]> {
	const stream = new AssistantMessageEventStream();
	const source: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider: "test",
		model: "test",
		usage,
		stopReason: "pending",
		timestamp: 0,
	};
	const projection = new StreamMessageProjection(stream, source);
	projection.projectParserEvents([
		{ type: "toolcall_start", index: 0, id: "call-1", name: "write" },
		...deltas.map((argumentsDelta) => ({ type: "toolcall_delta" as const, index: 0, argumentsDelta })),
	]);
	projection.finalizeDanglingToolCalls();
	stream.push({ type: "done", reason: "toolUse", message: projection.finalize(source, true) });
	return collect(stream);
}

type Route = (deltas: readonly string[], cut: boolean) => Promise<AssistantMessageEvent[]>;

/** `ending` is what the stream sends between the last piece and `interaction.completed`; a cut stream sends neither. */
function googleInteractionsRoute(ending: readonly unknown[]): Route {
	return (deltas, cut) =>
		collect(
			streamGoogleInteractions(testModel("google-interactions"), context, {
				headers: { Authorization: "Bearer test" },
				maxRetries: 0,
				fetch: sse(
					[
						{ event_type: "step.start", index: 0, step: { type: "function_call", id: "call-1", name: "write" } },
						...deltas.map((part) => ({
							event_type: "step.delta",
							index: 0,
							delta: { type: "arguments_delta", arguments: part },
						})),
						...(cut ? [] : ending),
						{ event_type: "interaction.completed", interaction: { id: "i-1", status: "requires_action" } },
					],
					cut,
				),
			}),
		);
}

const routes: Record<string, Route> = {
	"openai-completions": (deltas, cut) =>
		collect(
			streamCompletions(testModel("openai-completions"), context, {
				apiKey: "test",
				maxRetries: 0,
				fetch: sse(chatChunks(deltas), cut),
			}),
		),
	"mistral-conversations": (deltas, cut) =>
		collect(
			streamMistral(testModel("mistral-conversations"), context, {
				apiKey: "test",
				maxRetries: 0,
				fetch: sse(chatChunks(deltas), cut),
			}),
		),
	"google-interactions": googleInteractionsRoute([{ event_type: "step.stop", index: 0 }]),
	"google-interactions without step.stop": googleInteractionsRoute([]),
	"google-interactions with the open step's index used again": googleInteractionsRoute([
		{ event_type: "step.start", index: 0, step: { type: "function_call", id: "call-2", name: "write" } },
	]),
	"pi-messages": (deltas, cut) =>
		collect(
			streamPiMessages(testModel("pi-messages"), context, {
				apiKey: "test",
				fetch: sse(
					[
						{ type: "start" },
						{ type: "toolcall_start", contentIndex: 0, id: "call-1", toolName: "write" },
						...deltas.map((delta) => ({ type: "toolcall_delta", contentIndex: 0, delta })),
						...(cut
							? [{ type: "error", reason: "error", errorMessage: "connection reset", usage }]
							: [
									{
										type: "toolcall_end",
										contentIndex: 0,
										toolCall: {
											type: "toolCall",
											id: "call-1",
											name: "write",
											arguments: parseStreamingJson(deltas.join("")),
										},
									},
									{ type: "done", reason: "toolUse", usage },
								]),
					],
					false,
				),
			}),
		),
	"devin-agent": runDevin,
	"devin-agent repeating the text so far": (deltas, cut) =>
		runDevin(
			deltas.map((_, index) => deltas.slice(0, index + 1).join("")),
			cut,
		),
	"text tool calls": runTextToolCalls,
};

function split(text: string, size: number): string[] {
	return Array.from({ length: Math.ceil(text.length / size) }, (_, index) =>
		text.slice(index * size, (index + 1) * size),
	);
}

function finalArguments(events: readonly AssistantMessageEvent[]): ToolCall["arguments"] {
	const end = events.at(-1);
	const message = end?.type === "done" ? end.message : end?.type === "error" ? end.error : undefined;
	const call = message?.content.find((block) => block.type === "toolCall");
	if (call?.type !== "toolCall") throw new Error("Expected a tool call in the final message");
	return call.arguments;
}

afterEach(async () => {
	vi.restoreAllMocks();
	await closeStubServers();
});

// senpi#9550: these routes parsed all of a call's arguments again for every piece that arrived.
describe("streamed tool-call arguments on every route", () => {
	it.each(Object.entries(routes))("reads a large argument once: %s", async (_name, run) => {
		const args = { path: "src/page.ts", content: 'const 이름 = "값 😀";\n'.repeat(400) };
		const payload = JSON.stringify(args);
		const deltas = split(payload, 24);
		const parse = partialJson.parse;
		let scannedChars = 0;
		vi.spyOn(partialJson, "parse").mockImplementation((text: string, allow?: number) => {
			scannedChars += text.length;
			return parse(text, allow);
		});

		const events = await run(deltas, false);

		expect(finalArguments(events)).toEqual(args);
		expect(events.flatMap((event) => (event.type === "toolcall_delta" ? [event.delta] : []))).toEqual(deltas);
		expect(scannedChars).toBeLessThanOrEqual(payload.length * 2);
	});

	it.each(Object.entries(routes))("publishes after every piece what a full parse gives: %s", async (_name, run) => {
		for (const text of [
			'{"path":"a/b.ts","content":"x\\n\\t\\"q\\"\\u00e9한😀","count":42,"ok":true,"tags":["a",{"b":null}]}',
			'{"path":"a","content":"cut\\u12',
			'{"path":"a"}}',
		]) {
			const published: unknown[] = [];
			const push = AssistantMessageEventStream.prototype.push;
			const spy = vi.spyOn(AssistantMessageEventStream.prototype, "push").mockImplementation(function (
				this: AssistantMessageEventStream,
				...args
			) {
				const block = args[0].type === "toolcall_delta" ? args[0].partial.content[args[0].contentIndex] : undefined;
				if (block?.type === "toolCall") published.push(structuredClone(block.arguments));
				push.apply(this, args);
			});

			const pieces = [...text];
			await run(pieces, false);
			spy.mockRestore();

			expect(published).toEqual(pieces.map((_, index) => parseStreamingJson(pieces.slice(0, index + 1).join(""))));
		}
	});

	// The incremental parser recovers more of a broken string than a full parse does; a tool must not run with that.
	it.each(Object.entries(routes))("ends a call with the arguments a full parse gives: %s", async (_name, run) => {
		for (const broken of ['{"path":"a","content":"\\ud83d\\ue00]"}', '{"path":"a","content":"cut \\u12']) {
			expect(finalArguments(await run(split(broken, 3), false))).toEqual(parseStreamingJson(broken));
			expect(finalArguments(await run(split(broken, 3), true)), "cut stream").toEqual(parseStreamingJson(broken));
		}
	});
});
