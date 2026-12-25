import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { createFileOps, DEFAULT_COMPACTION_SETTINGS } from "../../src/core/compaction/index.ts";
import {
	runExtensionCompaction,
	type SpeculativeCompactionContext,
	type SpeculativeCompactionSnapshot,
} from "../../src/core/extensions/builtin/compaction/speculative.ts";
import { SessionManager } from "../../src/core/session-manager.ts";

/**
 * Incident 2026-08-16 (Discord IMG_1221.jpg): gemini-3.7-flash-high rejected
 * the compaction summarization request twice with
 * "400 INVALID_ARGUMENT: Please ensure that function call turn comes
 * immediately after a user turn or after a function response turn".
 *
 * Gemini rejects a functionCall model turn that follows another model turn,
 * and rejects a conversation whose first turn is not a user turn. Real
 * sessions contain adjacent assistant messages (split turns, retries), and
 * budget pruning/shrinking can drop the leading user message — both shapes
 * flow straight into the request today.
 */

const CONTEXT_WINDOW = 8_000;

function textMessage(role: "user" | "assistant", text: string, timestamp: number) {
	return { role, content: [{ type: "text" as const, text }], timestamp };
}

function toolCallingAssistant(text: string, callId: string, timestamp: number) {
	return {
		role: "assistant" as const,
		content: [
			{ type: "text" as const, text },
			{ type: "toolCall" as const, id: callId, name: "bash", arguments: { command: "ls" } },
		],
		timestamp,
	};
}

function toolResultMessage(callId: string, timestamp: number) {
	return {
		role: "toolResult" as const,
		toolCallId: callId,
		toolName: "bash",
		content: [{ type: "text" as const, text: "ok" }],
		timestamp,
	};
}

function createModelContext(
	messagesToSummarize: ReturnType<typeof Array.prototype.concat.call>,
	contextWindow = CONTEXT_WINDOW,
) {
	const registration = registerFauxProvider({ models: [{ id: "gateway-model", contextWindow }] });
	const model = registration.getModel();
	const sessionManager = SessionManager.inMemory();
	const modelRegistry = Object.create(null) as SpeculativeCompactionContext["modelRegistry"];
	if (modelRegistry) {
		modelRegistry.getApiKeyAndHeaders = vi.fn(async () => ({ ok: true as const, apiKey: "test-key" }));
	}
	const context = {
		model,
		sessionManager,
		modelRegistry,
		getContextUsage: () => ({ tokens: 0, percent: 0, contextWindow }),
		getMessageRevision: () => 1,
		applyCompaction: vi.fn(async () => ({ applied: true as const, reason: "ok" as const })),
	} as unknown as SpeculativeCompactionContext;
	const snapshot = {
		generation: 1,
		expectedRevision: 1,
		model,
		contextWindow,
		preparation: {
			firstKeptEntryId: "keep",
			messagesToSummarize,
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 4_000,
			fileOps: createFileOps(),
			settings: { ...DEFAULT_COMPACTION_SETTINGS },
		},
		promptVariant: "default" as const,
		origin: "blocking" as const,
		systemPrompt: "",
	} as unknown as SpeculativeCompactionSnapshot;
	return { registration, context, snapshot };
}

function requestRoles(registration: ReturnType<typeof registerFauxProvider>, callIndex: number): string[] {
	const call = registration.getCallLog()[callIndex];
	if (!call) throw new Error(`expected provider call ${callIndex}`);
	return call.context.messages.map((message) => (message as { role: string }).role);
}

describe("compaction summarization request turn order (Gemini function-call rule)", () => {
	it("Given adjacent assistant messages in the history When compaction runs Then the request has no adjacent assistants and starts with a user message", async () => {
		const history = [
			textMessage("user", "please continue", 1),
			textMessage("assistant", "first half of the answer", 2),
			toolCallingAssistant("second half, calling a tool", "call-1", 3),
			toolResultMessage("call-1", 4),
			textMessage("user", "thanks", 5),
		];
		const { registration, context, snapshot } = createModelContext(history);
		registration.setResponses([() => fauxAssistantMessage("A compact summary.")]);

		const result = await runExtensionCompaction(context, snapshot);

		expect(result).toBeDefined();
		const roles = requestRoles(registration, 0);
		expect(roles[0]).toBe("user");
		for (let index = 1; index < roles.length; index++) {
			expect(!(roles[index - 1] === "assistant" && roles[index] === "assistant")).toBe(true);
		}
	});

	// After a compaction inside a run, what it kept starts with an assistant message; the next one summarizes that part.
	it.each([
		{ label: "and a later user message", rest: [textMessage("user", "thanks", 5)] },
		{ label: "and no user message at all", rest: [] },
	])(
		"Given a history that starts with a tool call $label When compaction runs Then the summary request holds its result",
		async ({ rest }) => {
			const history = [
				toolCallingAssistant("reading the file", "call-1", 1),
				{ ...toolResultMessage("call-1", 2), content: [{ type: "text" as const, text: "the port is 4711" }] },
				textMessage("assistant", "noted", 3),
				...rest,
			];
			const { registration, context, snapshot } = createModelContext(history);
			registration.setResponses([() => fauxAssistantMessage("A compact summary.")]);

			expect(await runExtensionCompaction(context, snapshot)).toBeDefined();

			const sent = registration.getCallLog()[0]?.context.messages;
			expect(JSON.stringify(sent)).toContain("the port is 4711");
			expect(requestRoles(registration, 0).slice(0, 3)).toEqual(["user", "assistant", "toolResult"]);
		},
	);

	it("Given a provider that refuses the summary request as too long When it is retried Then the results are shortened and none is missing", async () => {
		const steps = ["a", "b", "c", "d", "e", "f"];
		const history = [
			textMessage("user", "read every part", 0),
			...steps.flatMap((step, index) => [
				toolCallingAssistant(`part ${step}`, step, index * 2 + 1),
				{
					...toolResultMessage(step, index * 2 + 2),
					content: [{ type: "text" as const, text: `<${step}>${`${step}-word `.repeat(1_000)}</${step}>` }],
				},
			]),
		];
		const { registration, context, snapshot } = createModelContext(history, 20_000);
		registration.setResponses([
			() =>
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: "prompt is too long: 21000 tokens > 20000 maximum",
				}),
			() => fauxAssistantMessage("A compact summary."),
		]);

		expect(await runExtensionCompaction(context, snapshot)).toBeDefined();

		const sent = JSON.stringify(registration.getCallLog()[1]?.context.messages);
		expect(steps.filter((step) => !sent.includes(`<${step}>`))).toEqual([]);
	});

	// About 15,000 tokens of results against an input budget of 60% of a 20,000 token window (senpi#9716).
	it("Given results that are too large together When compaction runs Then the oldest are shortened, the newest stays whole and none is missing", async () => {
		const steps = ["a", "b", "c", "d", "e"];
		const history = [
			textMessage("user", "read every part", 0),
			...steps.flatMap((step, index) => [
				toolCallingAssistant(`part ${step}`, step, index * 2 + 1),
				{
					...toolResultMessage(step, index * 2 + 2),
					content: [{ type: "text" as const, text: `<${step}>${`${step}-word `.repeat(1_700)}</${step}>` }],
				},
			]),
		];
		const { registration, context, snapshot } = createModelContext(history, 20_000);
		registration.setResponses([() => fauxAssistantMessage("A compact summary.")]);

		expect(await runExtensionCompaction(context, snapshot)).toBeDefined();

		const sent = JSON.stringify(registration.getCallLog()[0]?.context.messages);
		expect(steps.filter((step) => !sent.includes(`<${step}>`))).toEqual([]);
		expect(sent).toContain(`<e>${"e-word ".repeat(1_700)}</e>`);
		expect(sent).not.toContain("a-word ".repeat(1_700));
	});

	it("Given an overflow retry whose shrink drops the leading user message When compaction runs Then every attempt still starts with a user message", async () => {
		const history = Array.from({ length: 40 }, (_, index) =>
			textMessage(index % 2 === 0 ? "user" : "assistant", `entry-${index} ${"y".repeat(1_200)}`, index),
		);
		const { registration, context, snapshot } = createModelContext(history);
		registration.setResponses([
			() =>
				fauxAssistantMessage("discarded", {
					stopReason: "error",
					errorMessage: "Your input exceeds the context window of this model",
				}),
			() => fauxAssistantMessage("A compact summary."),
		]);

		const result = await runExtensionCompaction(context, snapshot);

		expect(result).toBeDefined();
		expect(registration.state.callCount).toBeGreaterThan(1);
		for (let callIndex = 0; callIndex < registration.state.callCount; callIndex++) {
			expect(requestRoles(registration, callIndex)[0]).toBe("user");
		}
	});
});
