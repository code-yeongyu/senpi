import type { Api, AssistantMessage, Context, Message, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	buildColdSeedFrames,
	framesApply,
} from "../../../src/core/extensions/builtin/anthropic-subscription/cold-seed-frames.ts";
import * as historyTranscript from "../../../src/core/extensions/builtin/anthropic-subscription/history-transcript.ts";
import { buildPromptBlocks } from "../../../src/core/extensions/builtin/anthropic-subscription/prompt-bridge.ts";

const model: Model<Api> = {
	id: "claude-opus-4-6",
	name: "claude-opus-4-6",
	api: "claude-sdk-oauth",
	provider: "anthropic-subscription",
	baseUrl: "claude-sdk-oauth",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const assistant = (content: AssistantMessage["content"]): Message => ({
	role: "assistant",
	content,
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 1,
});
const toolCall = assistant([{ type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "a" } }]);
const toolResult: Message = {
	role: "toolResult",
	toolCallId: "toolu_1",
	toolName: "read",
	content: [{ type: "text", text: "file" }],
	isError: false,
	timestamp: 1,
};

const texts = (blocks: readonly { type: string }[]) =>
	blocks.map((block) => ("text" in block ? block.text : block.type));

function frames(messages: Message[]) {
	const context: Context = { messages };
	const built = buildColdSeedFrames(historyTranscript, context, {
		sdkSessionId: "5f0c6f5e-0000-4000-8000-000000009756",
		cwd: "/work",
		model,
		customToolNameToSdk: new Map(),
	});
	return { seeded: built.entries.map((entry) => entry.type), prompt: texts(built.prompt) };
}

describe("senpi#9756 every user message after the last answer belongs to the new turn", () => {
	it.each([
		["a hidden reminder after the request", ["environment", "request", "reminder"]],
		["only injected context before it", ["environment", "request"]],
	])("sends a first turn with %s as one turn, with no seeded transcript", (_case, contents) => {
		const context: Context = { messages: contents.map(user) };

		expect(framesApply(context)).toBe(false);
		expect(texts(buildPromptBlocks(context))).toEqual(contents);
	});

	it("keeps the request and the reminder together after an earlier answer", () => {
		const messages = [
			user("first"),
			assistant([{ type: "text", text: "answer" }]),
			user("request"),
			user("reminder"),
		];

		expect(frames(messages)).toEqual({ seeded: ["user", "assistant"], prompt: ["request", "reminder"] });
		const flat = texts(buildPromptBlocks({ messages }));
		expect(flat.slice(flat.indexOf("\n</conversation_history>") + 2)).toEqual(["request", "reminder"]);
	});

	it("keeps messages typed during a tool call together after its result", () => {
		const messages = [user("first"), toolCall, toolResult, user("one more thing"), user("reminder")];

		expect(frames(messages)).toEqual({
			seeded: ["user", "assistant", "user"],
			prompt: ["one more thing", "reminder"],
		});
	});
});
