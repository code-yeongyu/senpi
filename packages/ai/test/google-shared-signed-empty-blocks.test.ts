import { describe, expect, it } from "vitest";
import { convertMessages } from "../src/api/google-shared.ts";
import type { AssistantMessage, Context, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// Gemini can attach `thoughtSignature` to a response part whose visible text is empty (e.g. a
// thought burst preceding a function call) and requires the signature echoed back on the next
// request. Dropping such blocks while rebuilding history silently breaks the reasoning chain:
// the model then intermittently ends a mid-task turn with a thought-only STOP and no tool call.
// These tests pin the rule: an empty text/thinking block is skipped only when it is UNSIGNED.

function makeModel(id = "gemini-3-pro-preview"): Model<"google-generative-ai"> {
	return {
		id,
		name: id,
		api: "google-generative-ai",
		provider: "google",
		baseUrl: "https://example.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	};
}

const VALID_SIG = "AAAAAAAAAAAAAAAAAAAAAA==";

function makeContext(
	model: { api: string; provider: string; id: string },
	content: AssistantMessage["content"],
): Context {
	const now = Date.now();
	return {
		messages: [
			{ role: "user", content: "Hi", timestamp: now },
			{
				role: "assistant",
				content,
				api: model.api as AssistantMessage["api"],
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
				stopReason: "toolUse",
				timestamp: now,
			},
		],
	};
}

describe("google-shared convertMessages — signed empty blocks", () => {
	// senpi#8812: foreign thinking must not become a visible reply, even with a valid-looking signature.
	it.each(["google-generative-ai", "google-vertex"] as const)("keeps only the visible Claude reply on %s", (api) => {
		const history = makeContext({ api: "anthropic-messages", provider: "anthropic", id: "claude" }, [
			{ type: "thinking", thinking: "private plan", thinkingSignature: VALID_SIG },
			{ type: "thinking", thinking: "unsigned plan" },
			{ type: "text", text: "Answer", textSignature: VALID_SIG },
		]);
		const contents = convertMessages({ ...makeModel(), api }, normalizeContext(history));
		expect(contents[1]).toEqual({ role: "model", parts: [{ text: "Answer" }] });
	});

	it.each([VALID_SIG, "-_8="])("echoes the same model's signed empty thinking block (%s)", (signature) => {
		const model = makeModel();
		const contents = convertMessages(
			model,
			normalizeContext(
				makeContext(model, [
					{ type: "thinking", thinking: "", thinkingSignature: signature },
					{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
				]),
			),
		);
		const modelTurn = contents.find((c) => c.role === "model");
		const signed = modelTurn?.parts?.filter((p) => p.thoughtSignature === signature) ?? [];
		expect(signed).toHaveLength(1);
		expect(signed[0]?.thought).toBe(true);
	});

	it("keeps a signed empty text block the same way", () => {
		const model = makeModel();
		const contents = convertMessages(
			model,
			normalizeContext(
				makeContext(model, [
					{ type: "text", text: "", textSignature: VALID_SIG },
					{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
				]),
			),
		);
		const modelTurn = contents.find((c) => c.role === "model");
		const signed = modelTurn?.parts?.filter((p) => p.thoughtSignature === VALID_SIG) ?? [];
		expect(signed).toHaveLength(1);
	});

	it("still drops unsigned empty blocks", () => {
		const model = makeModel();
		const contents = convertMessages(
			model,
			normalizeContext(
				makeContext(model, [
					{ type: "thinking", thinking: "" },
					{ type: "text", text: "   " },
					{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
				]),
			),
		);
		const modelTurn = contents.find((c) => c.role === "model");
		// The empty blocks drop; the unsigned tool call replays as text on Gemini 3+.
		expect(modelTurn?.parts).toHaveLength(1);
		expect(modelTurn?.parts?.[0]?.functionCall).toBeUndefined();
		expect(modelTurn?.parts?.[0]?.text).toBe('Previously used bash (id: call_1) with input {"command":"ls"}.');
	});

	it("still drops signed empty blocks from a different provider/model (signature unusable)", () => {
		const model = makeModel();
		const contents = convertMessages(
			model,
			normalizeContext(
				makeContext({ ...model, id: "other-model" }, [
					{ type: "thinking", thinking: "", thinkingSignature: VALID_SIG },
					{ type: "text", text: "", textSignature: VALID_SIG },
					{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
				]),
			),
		);
		const modelTurn = contents.find((c) => c.role === "model");
		expect(modelTurn?.parts).toHaveLength(1);
		expect(modelTurn?.parts?.[0]?.functionCall).toBeUndefined();
		expect(modelTurn?.parts?.[0]?.text).toBe('Previously used bash (id: call_1) with input {"command":"ls"}.');
		expect(JSON.stringify(modelTurn)).not.toContain(VALID_SIG);
	});
});
