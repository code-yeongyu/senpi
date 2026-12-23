import type { Api, Model } from "@earendil-works/pi-ai";
import { normalizeContext, parseStreamingJson } from "@earendil-works/pi-ai";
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
const parsed = vi.hoisted(() => ({ chars: 0 }));

vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
	const original = await importOriginal<typeof import("@earendil-works/pi-ai")>();
	return {
		...original,
		parseStreamingJson: (text: string | undefined) => {
			parsed.chars += text?.length ?? 0;
			return original.parseStreamingJson(text);
		},
	};
});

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
		const args = { title: "page", body: 'const 이름 = "값 😀";\n'.repeat(400) };
		const json = JSON.stringify(args);
		parsed.chars = 0;

		expect(await finalArguments(json, 24, "stopped")).toEqual(args);
		expect(parsed.chars).toBeLessThanOrEqual(json.length * 2);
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
