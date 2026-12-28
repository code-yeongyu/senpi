import { fauxAssistantMessage, fauxToolCall, type Model } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import {
	createSpeculativeCompactionSnapshot,
	runExtensionCompaction,
	type SpeculativeCompactionContext,
} from "../../src/core/extensions/builtin/compaction/speculative.ts";
import { ModelRegistry } from "../../src/core/model-registry.ts";
import { SessionManager } from "../../src/core/session-manager.ts";

type ReasoningPayload = {
	reasoning?: { effort?: string; summary?: string };
	reasoning_effort?: string;
};

function createContext(model: Model<any>, capture: (payload: ReasoningPayload) => never): SpeculativeCompactionContext {
	const authStorage = AuthStorage.inMemory();
	authStorage.setRuntimeApiKey(model.provider, "fake-key");
	const modelRegistry = ModelRegistry.inMemory(authStorage);
	modelRegistry.registerProvider(model.provider, {
		api: model.api,
		apiKey: "fake-key",
		baseUrl: model.baseUrl,
		models: [model],
	});
	const sessionManager = SessionManager.inMemory();
	sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "first user ".repeat(12_000) }],
		timestamp: Date.now() - 3_000,
	});
	sessionManager.appendMessage({
		...fauxAssistantMessage("first assistant ".repeat(12_000), { timestamp: Date.now() - 2_000 }),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 50_000,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 50_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	});
	sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "second user ".repeat(12_000) }],
		timestamp: Date.now() - 1_000,
	});

	return {
		cwd: process.cwd(),
		model,
		modelRegistry,
		sessionManager,
		getContextUsage: () => ({ tokens: 50_000, contextWindow: model.contextWindow, percent: 25 }),
		getMessageRevision: () => 1,
		prepareProviderRequest: async (messages) => ({
			messages,
			transformHeaders: async (headers) => headers,
			transformPayload: async (payload) => capture(payload as ReasoningPayload),
		}),
		applyCompaction: async () => ({ applied: true, reason: "ok" }),
	};
}

async function captureSummaryPayload(model: Model<any>, withToolHistory = false): Promise<ReasoningPayload> {
	let captured: ReasoningPayload | undefined;
	const sentinel = new Error("payload captured");
	const context = createContext(model, (payload) => {
		captured = payload;
		throw sentinel;
	});
	const snapshot = await createSpeculativeCompactionSnapshot(context, { generation: 1 });
	if (!snapshot) throw new Error("expected a compaction snapshot");

	if (withToolHistory) {
		const call = fauxToolCall("read", { path: "package.json" }, { id: "call_history" });
		snapshot.preparation.messagesToSummarize.push(fauxAssistantMessage([call], { stopReason: "toolUse" }), {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "file" }],
			isError: false,
			timestamp: 3,
		});
	}

	let failure: unknown;
	try {
		await runExtensionCompaction(context, snapshot);
	} catch (error) {
		failure = error;
	}
	expect(failure).toBeInstanceOf(Error);
	expect((failure as Error).message).toBe(sentinel.message);
	if (!captured) throw new Error("expected the provider payload hook to run");
	return captured;
}

const payloadCases = [
	{
		name: "OpenAI Responses",
		model: { ...getModel("openai", "gpt-5.4"), baseUrl: "http://127.0.0.1:9" },
		effort: "none",
	},
	{
		name: "Codex Responses",
		model: { ...getModel("chatgpt-subscription", "gpt-5.5"), baseUrl: "http://127.0.0.1:9" },
		effort: "none",
	},
	{
		name: "Azure Responses",
		model: {
			...getModel("azure-openai-responses", "gpt-5.4"),
			baseUrl: "https://test-resource.openai.azure.com/openai/v1",
		},
		effort: "low",
	},
] as const;

const relayModel: Model<"openai-completions"> = {
	api: "openai-completions",
	id: "reasoner",
	name: "Relay reasoner",
	provider: "relay",
	baseUrl: "http://127.0.0.1:9",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_768,
};

describe("compaction summarization provider payloads", () => {
	// Every Responses-family adapter must omit `reasoning.summary` when compaction
	// asks for no summary. The Codex backend rejects a string sentinel such as
	// "off" with `[ReasoningSummaryParam] [invalid_enum_value]`, which aborted
	// compaction outright (issue #415).
	it.each(payloadCases)("uses the cheapest legal effort without a summary for $name", async ({ model, effort }) => {
		const payload = await captureSummaryPayload(model);
		expect(payload.reasoning?.effort).toBe(effort);
		expect(payload.reasoning).not.toHaveProperty("summary");
	});

	// #8583: inspect the raw adapter payload before extension hooks can remove empty arrays.
	it("omits even an empty tools field when replaying a tool result without active tools", async () => {
		const payload = await captureSummaryPayload(relayModel, true);
		expect(payload).toMatchObject({
			messages: expect.arrayContaining([expect.objectContaining({ role: "tool", tool_call_id: "call_history" })]),
		});
		expect(payload).not.toHaveProperty("tools");
		expect(payload).not.toHaveProperty("tool_choice");
	});

	// #8585: a high-only reasoning model would default to a 16,384-token budget.
	it.each([
		[32_768, 2_048],
		[3_000, 1_500],
	])("reserves answer room under a %i-token ceiling", async (maxTokens, cap) => {
		const payload = await captureSummaryPayload({
			...relayModel,
			maxTokens,
			thinkingLevelMap: { off: null, minimal: null, low: null, medium: null },
			compat: { thinkingTokenBudgetField: "thinking_token_budget", maxTokensField: "max_tokens" },
		});
		expect(payload).toMatchObject({ max_tokens: maxTokens, thinking_token_budget: cap });
	});

	it.each(["google-generative-ai", "google-vertex"])(
		"uses a bounded numeric budget or discrete level on %s",
		async (api) => {
			const model = { ...relayModel, api, maxTokens: 3000 };
			const numeric = await captureSummaryPayload({ ...model, id: "gemini-2.5-pro" });
			expect(numeric).toMatchObject({ config: { maxOutputTokens: 3000, thinkingConfig: { thinkingBudget: 1500 } } });
			const discrete = await captureSummaryPayload({ ...model, id: "gemini-4-neon" });
			expect(discrete).toMatchObject({ config: { thinkingConfig: { thinkingLevel: "LOW" } } });
			expect(discrete).not.toHaveProperty("config.thinkingConfig.thinkingBudget");
		},
	);

	it("uses the lowest supported effort for Responses models that reject none", async () => {
		const payload = await captureSummaryPayload({
			...relayModel,
			api: "openai-responses",
			thinkingLevelMap: { off: null, minimal: null },
		});
		expect(payload.reasoning?.effort).toBe("low");
	});

	it("disables Anthropic thinking before the first summary token", async () => {
		const payload = await captureSummaryPayload({ ...relayModel, api: "anthropic-messages" });
		expect(payload).toMatchObject({ max_tokens: 32_768, thinking: { type: "disabled" } });
	});

	// #8585: the switch belongs to the wire format, regardless of provider or model name.
	it.each([
		{ thinkingFormat: "qwen", expected: { enable_thinking: false } },
		{ thinkingFormat: "qwen-chat-template", expected: { chat_template_kwargs: { enable_thinking: false } } },
		{ thinkingFormat: "deepseek", expected: { thinking: { type: "disabled" } } },
		{ thinkingFormat: "together", expected: { reasoning: { enabled: false } } },
		{ thinkingFormat: "zai", expected: { thinking: { type: "disabled" } } },
		{ thinkingFormat: "string-thinking", expected: { thinking: "none" } },
	] as const)("disables $thinkingFormat thinking only when supported", async ({ thinkingFormat, expected }) => {
		const model: Model<"openai-completions"> = {
			...relayModel,
			compat: { thinkingFormat, supportsReasoningEffort: true },
		};
		const payload = await captureSummaryPayload(model);
		expect(payload).toMatchObject(expected);
		expect(payload).not.toHaveProperty("reasoning_effort");
	});

	it("uses a mapped off value on a Completions model without a thinking switch", async () => {
		const payload = await captureSummaryPayload({ ...relayModel, thinkingLevelMap: { off: "none" } });
		expect(payload.reasoning_effort).toBe("none");
	});

	it("retains low effort when a relay rejects disabled thinking", async () => {
		const payload = await captureSummaryPayload({
			...relayModel,
			compat: { thinkingFormat: "zai", supportsReasoningEffort: true, supportsDisabledThinking: false },
		});
		expect(payload).toMatchObject({ thinking: { type: "enabled" }, reasoning_effort: "low" });
	});

	it("uses low reasoning for Kimi when its catalog rejects minimal", async () => {
		const model = { ...getModel("moonshotai", "kimi-k3"), baseUrl: "http://127.0.0.1:9" };
		const payload = await captureSummaryPayload(model);
		expect(payload.reasoning_effort).toBe("low");
	});
});
