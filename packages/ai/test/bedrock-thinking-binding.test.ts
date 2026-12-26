import { BedrockRuntimeClient, BedrockRuntimeServiceException } from "@aws-sdk/client-bedrock-runtime";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { AssistantMessage, Context, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import refusal from "./fixtures/anthropic-thinking-binding-400.json" with { type: "json" };

const BETA = "thinking-binding-controls-2026-08-01";
const DROP = { prefix_mismatch_behavior: "drop_block" };
const adaptive: Model<"bedrock-converse-stream"> = {
	id: "global.anthropic.claude-opus-5-6",
	name: "Claude Opus 5.6 (Global)",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 32000,
};
const budgeted = { ...adaptive, id: "global.anthropic.claude-haiku-4-5", name: "Claude Haiku 4.5 (Global)" };

type Sent = {
	messages: { role: string; content: Record<string, unknown>[] }[];
	additionalModelRequestFields?: { thinking?: Record<string, unknown>; anthropic_beta?: string[] };
};
let sent: Sent[];
let respond: (attempt: number) => Promise<unknown>;

const refused = (message: string) =>
	Promise.reject(
		new BedrockRuntimeServiceException({
			name: "ValidationException",
			message,
			$fault: "client",
			$metadata: { httpStatusCode: 400 },
		}),
	);
const answered = () =>
	Promise.resolve({
		$metadata: { httpStatusCode: 200 },
		stream: (async function* () {
			yield { messageStart: { role: "assistant" } };
			yield { messageStop: { stopReason: "end_turn" } };
		})(),
	});

function reply(model: Model<"bedrock-converse-stream">, content: AssistantMessage["content"]): AssistantMessage {
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost },
		stopReason: "stop",
		timestamp: 2,
	};
}

const thinking = { type: "thinking" as const, thinking: "a thought", thinkingSignature: "c2lnbmF0dXJl" };
const answer = { type: "text" as const, text: "an answer" };

function ask(model = adaptive, context: Partial<Context> = {}, sessionId?: string) {
	const messages: Context["messages"] = context.messages ?? [
		{ role: "user", content: "a question", timestamp: 1 },
		reply(model, [thinking, answer]),
		{ role: "user", content: "again", timestamp: 3 },
	];
	return streamBedrock(model, normalizeContext({ ...context, messages }), {
		cacheRetention: "none",
		reasoning: "high",
		sessionId,
	}).result();
}

const fields = (index: number) => sent[index]?.additionalModelRequestFields;
const replayed = (index: number) => JSON.stringify(sent[index]?.messages).includes("reasoningContent");

describe("signed thinking on Bedrock (senpi#9829)", () => {
	beforeEach(() => {
		sent = [];
		respond = answered;
		vi.spyOn(BedrockRuntimeClient.prototype, "send").mockImplementation((command: { input: unknown }) => {
			sent.push(structuredClone(command.input) as Sent);
			return respond(sent.length);
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
		cleanupSessionResources();
	});

	it.each([adaptive, budgeted])("asks $id to drop a block bound to another conversation", async (model) => {
		expect((await ask(model)).stopReason).toBe("stop");
		expect(replayed(0)).toBe(true);
		expect(fields(0)?.thinking).toMatchObject({ block_binding: DROP });
		expect(fields(0)?.anthropic_beta).toContain(BETA);
	});

	it("keeps the other beta of a budget-based model", async () => {
		await ask(budgeted);
		expect(fields(0)?.anthropic_beta).toEqual(["interleaved-thinking-2025-05-14", BETA]);
	});

	it("sends neither the setting nor the beta without signed thinking to replay", async () => {
		await ask(adaptive, { messages: [{ role: "user", content: "a question", timestamp: 1 }] });
		expect(fields(0)?.thinking).not.toHaveProperty("block_binding");
		expect(fields(0)?.anthropic_beta).toBeUndefined();
	});

	it("goes on without the old thinking when the block is refused all the same, and remembers it", async () => {
		respond = (attempt) => (attempt === 1 ? refused(refusal.error.message) : answered());
		const result = await ask(adaptive, {}, "session-1");

		expect(result.stopReason).toBe("stop");
		expect(sent).toHaveLength(2);
		expect(replayed(1)).toBe(false);
		expect(JSON.stringify(sent[1]?.messages)).toContain("an answer");
		expect(result.diagnostics).toEqual([expect.objectContaining({ type: "anthropic_thinking_binding_recovery" })]);

		await ask(adaptive, {}, "session-1");
		expect(sent).toHaveLength(3);
		expect(replayed(2)).toBe(false);
	});

	it("goes on without the setting where it is not known", async () => {
		respond = (attempt) =>
			attempt === 1 ? refused("thinking.block_binding: Extra inputs are not permitted") : answered();
		expect((await ask(adaptive, {}, "session-2")).stopReason).toBe("stop");
		expect(fields(1)?.thinking).not.toHaveProperty("block_binding");
		expect(fields(1)?.anthropic_beta).toBeUndefined();
		expect(replayed(1)).toBe(true);
	});

	it("reports a refusal that nothing is left to remove for, after one retry", async () => {
		respond = () => refused(refusal.error.message);
		const result = await ask();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("bound to a different conversation");
		expect(sent).toHaveLength(2);
	});

	it.each([
		{ id: adaptive.id, model: adaptive, type: "adaptive" },
		{ id: budgeted.id, model: budgeted, type: undefined },
	])("keeps a running tool call of $id after the retry", async ({ model, type }) => {
		respond = (attempt) => (attempt === 1 ? refused(refusal.error.message) : answered());
		const result = await ask(model, {
			tools: [{ name: "look", description: "Look", parameters: Type.Object({}) }],
			messages: [
				{ role: "user", content: "a question", timestamp: 1 },
				{
					...reply(model, [thinking, { type: "toolCall", id: "call_1", name: "look", arguments: {} }]),
					stopReason: "toolUse",
				},
				{
					role: "toolResult",
					toolCallId: "call_1",
					toolName: "look",
					content: [answer],
					isError: false,
					timestamp: 3,
				},
			],
		});
		expect(result.stopReason).toBe("stop");
		expect(JSON.stringify(sent[1]?.messages)).toContain("call_1");
		expect(replayed(1)).toBe(false);
		expect(fields(1)?.thinking?.type).toBe(type);
	});
});
