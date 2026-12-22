import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	clearForcedToolChoiceRefusals,
	FORCED_TOOL_CHOICE_STREAM_ERROR_DIAGNOSTIC,
	hasRefusedForcedToolChoice,
} from "@earendil-works/pi-ai/utils/tool-choice-fallback";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ForcedToolChoiceRecovery } from "../../../src/core/retry-fallback/forced-tool-choice.ts";
import { getAssistantTexts, type Harness } from "../harness.ts";
import {
	createGatewaySession,
	FORCED_TODO,
	PRIMARY_ID,
	primaryTarget,
	PROVIDER,
	SECONDARY_ID,
	sseErrorEvent,
	startGateway,
	textChunk,
	toolCallChunk,
	UPSTREAM_ERROR_EVENT,
	writeSse,
} from "./9386-forced-tool-choice-harness.ts";

// senpi#9386
describe("first-turn forced todo stream error recovery (senpi#9386)", () => {
	const harnesses: Harness[] = [];
	const closers: Array<() => Promise<void>> = [];

	beforeEach(() => clearForcedToolChoiceRefusals());

	afterEach(async () => {
		clearForcedToolChoiceRefusals();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (closers.length > 0) await closers.pop()?.();
	});

	it("retries once on the same model without forced tool_choice instead of falling back, and remembers the model for later sessions", async () => {
		const gateway = await startGateway((req, _index, res) => {
			if (req.model === PRIMARY_ID && req.toolChoice !== undefined) {
				writeSse(res, [textChunk("Code review catches bugs early."), UPSTREAM_ERROR_EVENT]);
				return;
			}
			writeSse(res, [textChunk(`answered by ${req.model}`), textChunk("", "stop"), "[DONE]"]);
		});
		closers.push(gateway.close);

		const first = await createGatewaySession(harnesses, gateway.baseUrl, { withFallback: true });
		await first.session.prompt("Write two short sentences about code review.");

		expect(gateway.requests).toEqual([
			{ model: PRIMARY_ID, toolChoice: FORCED_TODO },
			{ model: PRIMARY_ID, toolChoice: undefined },
		]);
		expect(first.eventsOfType("retry_fallback_applied")).toEqual([]);
		expect(getAssistantTexts(first)).toEqual([`answered by ${PRIMARY_ID}`]);
		expect(hasRefusedForcedToolChoice(primaryTarget(gateway.baseUrl))).toBe(true);

		const second = await createGatewaySession(harnesses, gateway.baseUrl, { withFallback: true });
		await second.session.prompt("Write two short sentences about testing.");

		expect(gateway.requests).toHaveLength(3);
		expect(gateway.requests[2]).toEqual({ model: PRIMARY_ID, toolChoice: undefined });
		expect(getAssistantTexts(second)).toEqual([`answered by ${PRIMARY_ID}`]);
	});

	it("recovers on the same model even when no fallback chain is configured", async () => {
		const gateway = await startGateway((req, _index, res) => {
			if (req.toolChoice !== undefined) {
				writeSse(res, [textChunk("Partial answer."), UPSTREAM_ERROR_EVENT]);
				return;
			}
			writeSse(res, [textChunk("Clean unforced answer."), textChunk("", "stop"), "[DONE]"]);
		});
		closers.push(gateway.close);

		const harness = await createGatewaySession(harnesses, gateway.baseUrl, { withFallback: false });
		await harness.session.prompt("Summarize the change.");

		expect(gateway.requests).toEqual([
			{ model: PRIMARY_ID, toolChoice: FORCED_TODO },
			{ model: PRIMARY_ID, toolChoice: undefined },
		]);
		expect(getAssistantTexts(harness)).toEqual(["Clean unforced answer."]);
	});

	it("does not remember the model or loop when the unforced retry also fails", async () => {
		const gateway = await startGateway((req, _index, res) => {
			if (req.model === PRIMARY_ID) {
				writeSse(res, [textChunk("Broken attempt."), UPSTREAM_ERROR_EVENT]);
				return;
			}
			writeSse(res, [textChunk("fallback recovered"), textChunk("", "stop"), "[DONE]"]);
		});
		closers.push(gateway.close);

		const harness = await createGatewaySession(harnesses, gateway.baseUrl, { withFallback: true });
		await harness.session.prompt("Summarize the change.");

		expect(gateway.requests).toEqual([
			{ model: PRIMARY_ID, toolChoice: FORCED_TODO },
			{ model: PRIMARY_ID, toolChoice: undefined },
			{ model: SECONDARY_ID, toolChoice: undefined },
		]);
		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(1);
		expect(hasRefusedForcedToolChoice(primaryTarget(gateway.baseUrl))).toBe(false);
	});

	it("does not treat an unforced stream error or a post-tool-call error as a forced tool_choice refusal", async () => {
		const gateway = await startGateway((req, _index, res) => {
			if (req.toolChoice !== undefined) {
				writeSse(res, [toolCallChunk("todo", '{"op":"view"}'), UPSTREAM_ERROR_EVENT]);
				return;
			}
			writeSse(res, [textChunk("Unforced text."), UPSTREAM_ERROR_EVENT]);
		});
		closers.push(gateway.close);

		const unforced = await createGatewaySession(harnesses, gateway.baseUrl, {
			withFallback: false,
			firstTurnPlan: "off",
		});
		await unforced.session.prompt("Summarize the change.");
		expect(gateway.requests).toEqual([{ model: PRIMARY_ID, toolChoice: undefined }]);

		const withToolCall = await createGatewaySession(harnesses, gateway.baseUrl, {
			withFallback: false,
			firstTurnPlan: "force",
		});
		await withToolCall.session.prompt("Summarize the change.");
		expect(gateway.requests).toHaveLength(2);
		expect(gateway.requests[1]).toEqual({ model: PRIMARY_ID, toolChoice: FORCED_TODO });
		expect(hasRefusedForcedToolChoice(primaryTarget(gateway.baseUrl))).toBe(false);
	});

	it("recovers a post-content thinking-blaming stream error without permanently remembering the model", async () => {
		const gateway = await startGateway((req, _index, res) => {
			if (req.toolChoice !== undefined) {
				writeSse(res, [
					textChunk("Partial text."),
					sseErrorEvent(
						"server_error",
						"Thinking mode cannot force tool_choice on this request.",
						"upstream_server_error",
					),
				]);
				return;
			}
			writeSse(res, [textChunk("Recovered without forced choice."), textChunk("", "stop"), "[DONE]"]);
		});
		closers.push(gateway.close);

		const harness = await createGatewaySession(harnesses, gateway.baseUrl, { withFallback: true });
		await harness.session.prompt("Summarize the change.");

		expect(gateway.requests).toEqual([
			{ model: PRIMARY_ID, toolChoice: FORCED_TODO },
			{ model: PRIMARY_ID, toolChoice: undefined },
		]);
		expect(harness.eventsOfType("retry_fallback_applied")).toEqual([]);
		expect(getAssistantTexts(harness)).toEqual(["Recovered without forced choice."]);
		expect(hasRefusedForcedToolChoice(primaryTarget(gateway.baseUrl))).toBe(false);
	});

	it.each<[string, string, string]>([
		["in-stream rate_limit_error (429)", "rate_limit_error", "429 Too Many Requests: rate limit exceeded"],
		["in-stream subscription usage_limit_error", "usage_limit_error", "Monthly usage limit reached"],
		["in-stream authentication_error (401)", "authentication_error", "401 Unauthorized: invalid api key"],
	])("does not run immediate unforced recovery or remember the model on %s", async (_label, type, message) => {
		const gateway = await startGateway((req, _index, res) => {
			if (req.model === PRIMARY_ID) {
				writeSse(res, [textChunk("Partial text."), sseErrorEvent(type, message, null)]);
				return;
			}
			writeSse(res, [textChunk("fallback answer"), textChunk("", "stop"), "[DONE]"]);
		});
		closers.push(gateway.close);

		const harness = await createGatewaySession(harnesses, gateway.baseUrl, { withFallback: true, maxRetries: 0 });
		await harness.session.prompt("Summarize the change.");

		expect(gateway.requests).toEqual([
			{ model: PRIMARY_ID, toolChoice: FORCED_TODO },
			{ model: SECONDARY_ID, toolChoice: undefined },
		]);
		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(1);
		expect(hasRefusedForcedToolChoice(primaryTarget(gateway.baseUrl))).toBe(false);
	});

	it("rejects rate-limit, usage-limit, and auth messages in ForcedToolChoiceRecovery.decide even with a stamped diagnostic", () => {
		const recovery = new ForcedToolChoiceRecovery();
		const model = {
			...primaryTarget("http://127.0.0.1:9999/v1"),
			name: "Gemini Helium",
			reasoning: false,
			input: ["text"] as ("text" | "image")[],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8192,
		};
		const makeErrorMessage = (errorMessage: string, extra?: Partial<AssistantMessage>): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text: "Partial" }],
			api: "openai-completions",
			provider: PROVIDER,
			model: PRIMARY_ID,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage,
			diagnostics: [{ type: FORCED_TOOL_CHOICE_STREAM_ERROR_DIAGNOSTIC, timestamp: 1 }],
			timestamp: 1,
			...extra,
		});

		expect(recovery.decide(makeErrorMessage("429 Too Many Requests"), model, false)).toBe("not-forced-tool-choice");
		expect(
			recovery.decide(
				makeErrorMessage("You have hit your plan limit", { errorCause: { type: "usage_limit", scope: "account" } }),
				model,
				false,
			),
		).toBe("not-forced-tool-choice");
		expect(recovery.decide(makeErrorMessage("401 Unauthorized: invalid_api_key"), model, false)).toBe(
			"not-forced-tool-choice",
		);
		expect(recovery.decide(makeErrorMessage("The provider failed to complete the request."), model, false)).toBe(
			"recover",
		);
	});
});
