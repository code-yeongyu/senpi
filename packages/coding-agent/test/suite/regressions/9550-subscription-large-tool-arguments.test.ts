import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { EventStream, normalizeContext, parseStreamingJson } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	overrideSdkBoundary,
	resetSdkBoundary,
	type SDKMessage,
	type SdkQueryHandle,
} from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { AssistantCommitBoundary } from "../../../src/core/extensions/builtin/anthropic-subscription/session-commit-boundary.ts";
import { streamAnthropicSubscription } from "../../../src/core/extensions/builtin/anthropic-subscription/stream.ts";

// #9550: the subscription route read all of a tool call's arguments again for every piece that arrived.
const model = {
	id: "claude-test",
	name: "Claude test",
	api: "claude-sdk-oauth",
	provider: "anthropic-subscription",
	baseUrl: "claude-sdk-oauth",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
} satisfies Model<Api>;

function streamEvent(event: unknown): SDKMessage {
	const message: unknown = { type: "stream_event", event, parent_tool_use_id: null, uuid: "evt", session_id: "s" };
	return message as SDKMessage;
}

type Ending = "stopped" | "left open" | "thrown";

/** Streams one custom-tool call and ends the query after its stop event, without it, or with a failure. */
function streamCall(json: string, size: number, ending: Ending) {
	const messages = [
		streamEvent({ type: "message_start", message: { id: "msg-1", usage: { input_tokens: 1, output_tokens: 0 } } }),
		streamEvent({
			type: "content_block_start",
			index: 0,
			content_block: { type: "tool_use", id: "call-1", name: "mcp__test__publish", input: {} },
		}),
		...Array.from({ length: Math.ceil(json.length / size) }, (_, index) =>
			streamEvent({
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json: json.slice(index * size, (index + 1) * size) },
			}),
		),
	];
	overrideSdkBoundary({
		query: (): SdkQueryHandle => ({
			async *[Symbol.asyncIterator]() {
				yield* messages;
				if (ending === "thrown") throw new Error("connection reset");
				if (ending === "stopped") yield streamEvent({ type: "content_block_stop", index: 0 });
				yield streamEvent({
					type: "message_delta",
					delta: { stop_reason: "tool_use" },
					usage: { output_tokens: 1 },
				});
			},
			async interrupt() {},
			close() {},
		}),
	});
	return streamAnthropicSubscription(model, normalizeContext({ messages: [] }), { cwd: process.cwd() });
}

async function finalArguments(json: string, size: number, ending: Ending): Promise<unknown> {
	const message = await streamCall(json, size, ending).result();
	const call = message.content[0];
	if (call?.type !== "toolCall") throw new Error(`Expected a tool call: ${message.errorMessage}`);
	return call.arguments;
}

afterEach(() => {
	resetSdkBoundary();
});

describe("subscription tool-call arguments", () => {
	it("reads a large argument once", async () => {
		const line = 'const 이름 = "값 😀";\n';
		const args = { title: "page", body: line.repeat(400) };
		const json = JSON.stringify(args);
		// Vitest parses source maps through the spy whenever an error stack is formatted, and this file's map holds `line`
		// once. Only the streamed text holds it twice in a row.
		const streamedText = JSON.stringify(line.repeat(2)).slice(1, -1);
		const parse = JSON.parse;
		let scannedChars = 0;
		const spy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
			if (text.includes(streamedText)) scannedChars += text.length;
			return parse(text, reviver);
		});

		expect(await finalArguments(json, 24, "stopped")).toEqual(args);
		spy.mockRestore();
		expect(scannedChars).toBeLessThanOrEqual(json.length * 2);
	});

	it("publishes after every piece what a full parse gives", async () => {
		for (const text of [
			'{"title":"a","body":"x\\n\\t\\"q\\"\\u00e9한😀","count":42,"ok":true,"tags":["a",{"b":null}]}',
			'{"title":"a","body":"cut\\u12',
			'{"title":"a"}}',
		]) {
			const published: unknown[] = [];
			const push = EventStream.prototype.push;
			const spy = vi.spyOn(EventStream.prototype, "push").mockImplementation(function (
				this: EventStream<unknown>,
				event,
			) {
				const { type, partial } = event as { type: string; partial: AssistantMessage };
				const block = type === "toolcall_delta" ? partial.content[0] : undefined;
				if (block?.type === "toolCall") published.push(structuredClone(block.arguments));
				push.call(this, event);
			});

			await finalArguments(text, 1, "stopped");
			spy.mockRestore();

			expect(published).toEqual(
				Array.from({ length: text.length }, (_, index) => parseStreamingJson(text.slice(0, index + 1))),
			);
		}
	});

	const broken = ['{"title":"a","body":"\\ud83d\\ue00]"}', '{"title":"a","body":"cut \\u12'];

	it.each(["stopped", "left open", "thrown"] as const)(
		"gives broken JSON the arguments a full parse gives when the call is %s",
		async (ending) => {
			for (const json of broken) expect(await finalArguments(json, 3, ending)).toEqual(parseStreamingJson(json));
		},
	);

	it("does not look rewritten to the commit boundary when the query leaves the call open", async () => {
		for (const json of broken) {
			const boundary = new AssistantCommitBoundary();
			const stream = streamCall(json, 3, "left open");
			for await (const event of stream) {
				if ("partial" in event) boundary.captureProviderFinal("session", event.partial);
			}
			expect(boundary.commit("session", await stream.result(), model.id).outcome).toBe("clean");
		}
	});
});
