import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, type FauxResponseFactory, fauxToolCall } from "@earendil-works/pi-ai";
import { KIMI_CODE_RETRY_PROFILE } from "@earendil-works/pi-ai/utils/retry-profile/profiles";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, getAssistantTexts, type Harness, type HarnessOptions } from "../harness.ts";
import { neverStartsStream } from "../stream-start-stall-support.ts";

const primary = "faux/faux-1";
const fallback = "faux/faux-2";
const STREAM_START_MS = 300_000;

const silentPrimaryOnly: FauxResponseFactory = (context, options, state, model) => {
	if (model.id !== "faux-1") return fauxAssistantMessage("fallback answer");
	const step = neverStartsStream();
	if (typeof step !== "function") throw new Error("expected a silent response factory");
	return step(context, options, state, model);
};

/** Two of these spend the default wait budget; one leaves room in it. */
const SLOW_FAILURE_MS = 200_000;
const OVERLOADED = "overloaded_error";

const waitOnClock = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A provider attempt that takes `ms` of fake time and then ends with `errorMessage`. */
function failsAfter(ms: number, errorMessage: string): FauxResponseFactory {
	return async () => {
		await waitOnClock(ms);
		return fauxAssistantMessage("", { stopReason: "error", errorMessage });
	};
}

/**
 * senpi#9420: a silent provider endpoint (accepts the request, never emits a first
 * stream event) must reach the configured fallback chain within a bounded wait, not
 * (maxRetries + 1) copies of the stream-start bound (~30.5 minutes with defaults).
 */
describe("senpi#9420 silent provider wait before fallback", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
		vi.useRealTimers();
	});

	async function open(options: HarnessOptions = {}): Promise<Harness> {
		vi.useFakeTimers();
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: { retry: { enabled: true, fallbackChains: { [primary]: [fallback] } } },
			fallbackNow: () => Date.now(),
			fallbackWallNow: () => Date.now(),
			...options,
		});
		harnesses.push(harness);
		harness.agent.streamStartTimeoutMs = STREAM_START_MS;
		return harness;
	}

	/** Runs one prompt to its end on the fake clock and reports when the fallback was applied. */
	async function runTurn(harness: Harness): Promise<number | undefined> {
		const startedAt = Date.now();
		let done = false;
		let fallbackAt: number | undefined;
		const turn = harness.session.prompt("hello").then(
			() => {
				done = true;
			},
			() => {
				done = true;
			},
		);
		for (let i = 0; i < 20_000 && !done; i++) {
			await vi.advanceTimersByTimeAsync(250);
			if (fallbackAt === undefined && harness.eventsOfType("retry_fallback_applied").length > 0) {
				fallbackAt = Date.now() - startedAt;
			}
		}
		await vi.advanceTimersByTimeAsync(1_000);
		await turn;
		await harness.session.waitForIdle();
		return fallbackAt;
	}

	async function measure(
		settings: HarnessOptions["settings"],
	): Promise<{ harness: Harness; fallbackAt: number | undefined }> {
		const harness = await open(settings ? { settings } : {});
		harness.setResponses(Array.from({ length: 8 }, () => silentPrimaryOnly));
		return { harness, fallbackAt: await runTurn(harness) };
	}

	const calledModels = (harness: Harness) => harness.faux.getCallLog().map((call) => call.modelId);

	it("reaches the fallback chain within one stream-start window with default settings", async () => {
		const { harness, fallbackAt } = await measure(undefined);

		expect(harness.eventsOfType("retry_fallback_applied")).toMatchObject([
			{ from: primary, to: fallback, chainKey: primary, reason: "transient" },
		]);
		expect(fallbackAt).toBe(STREAM_START_MS);
		expect(harness.faux.state.callCount).toBe(2);
		expect(getAssistantTexts(harness).at(-1)).toBe("fallback answer");
	});

	it("leaves the retry budget unlimited when the wait budget is disabled", async () => {
		const { harness, fallbackAt } = await measure({
			retry: { enabled: true, maxSameModelWaitMs: 0, fallbackChains: { [primary]: [fallback] } },
		});

		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(1);
		expect(harness.faux.state.callCount).toBe(7);
		expect(fallbackAt).toBeGreaterThan(STREAM_START_MS * 2);
		expect(getAssistantTexts(harness).at(-1)).toBe("fallback answer");
	});

	it("keeps the full same-model retry budget when no fallback chain is configured", async () => {
		const { harness } = await measure({ retry: { enabled: true, fallbackChains: { "*": [] } } });

		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(0);
		expect(harness.faux.state.callCount).toBe(6);
		expect(
			harness.eventsOfType("auto_retry_end").map((event) => ({ success: event.success, attempt: event.attempt })),
		).toEqual([{ success: false, attempt: 5 }]);
	});

	it("keeps the full same-model retry budget when every fallback rung is unavailable", async () => {
		const { harness } = await measure({
			retry: { enabled: true, fallbackChains: { [primary]: ["faux/missing-model"] } },
		});

		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(0);
		expect(harness.faux.state.callCount).toBe(6);
		expect(
			harness.eventsOfType("auto_retry_end").map((event) => ({ success: event.success, attempt: event.attempt })),
		).toEqual([{ success: false, attempt: 5 }]);
	});

	it("measures attempts on the monotonic clock when the wall clock jumps", async () => {
		let wallJumpMs = 0;
		const harness = await open({ fallbackWallNow: () => Date.now() + wallJumpMs });
		harness.setResponses([
			() => {
				wallJumpMs = 3_600_000;
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: OVERLOADED });
			},
			fauxAssistantMessage("primary answer"),
		]);

		await runTurn(harness);

		expect(calledModels(harness)).toEqual(["faux-1", "faux-1"]);
		expect(harness.eventsOfType("retry_fallback_applied")).toEqual([]);
	});

	it("gives the next rung a fresh wait budget after a hop to another model", async () => {
		const harness = await open({
			models: [{ id: "faux-1" }, { id: "faux-2" }, { id: "faux-3" }],
			settings: { retry: { enabled: true, fallbackChains: { [primary]: [fallback, "faux/faux-3"] } } },
		});
		harness.setResponses([
			failsAfter(SLOW_FAILURE_MS, OVERLOADED),
			failsAfter(SLOW_FAILURE_MS, OVERLOADED),
			failsAfter(SLOW_FAILURE_MS, OVERLOADED),
			fauxAssistantMessage("second rung answer"),
		]);

		await runTurn(harness);

		expect(calledModels(harness)).toEqual(["faux-1", "faux-1", "faux-2", "faux-2"]);
	});

	it("gives the same model at another thinking level a fresh wait budget", async () => {
		const rungs: string[] = [];
		const harness = await open({
			models: [{ id: "faux-1", reasoning: true }, { id: "faux-2" }],
			settings: { retry: { enabled: true, fallbackChains: { [primary]: ["faux/faux-1:low", fallback] } } },
		});
		harness.session.setThinkingLevel("high");
		const steps = [
			failsAfter(SLOW_FAILURE_MS, OVERLOADED),
			// A hard error parks only the failing level, so the walk may stay on this model.
			failsAfter(0, "400 invalid_request_error: unsupported value"),
			failsAfter(SLOW_FAILURE_MS, OVERLOADED),
			() => fauxAssistantMessage("answer"),
		];
		harness.setResponses(
			steps.map((step): FauxResponseFactory => (context, options, state, model) => {
				rungs.push(`${model.id}:${harness.session.thinkingLevel}`);
				return step(context, options, state, model);
			}),
		);

		await runTurn(harness);

		expect(rungs).toEqual(["faux-1:high", "faux-1:high", "faux-1:low", "faux-1:low"]);
	});

	it("gives a model the user picks again a fresh wait budget", async () => {
		const harness = await open();
		const pick = async (id: string) => {
			const model = harness.getModel(id);
			if (!model) throw new Error(`missing ${id}`);
			await harness.session.setModel(model);
		};
		harness.setResponses([
			async (context, options, state, model) => {
				await pick("faux-2");
				await pick("faux-1");
				return failsAfter(SLOW_FAILURE_MS, OVERLOADED)(context, options, state, model);
			},
			failsAfter(SLOW_FAILURE_MS, OVERLOADED),
			fauxAssistantMessage("picked model answer"),
		]);

		await runTurn(harness);

		expect(calledModels(harness)).toEqual(["faux-1", "faux-1", "faux-1"]);
	});

	it.each([
		{ route: "after-turn-budget", retryProfile: KIMI_CODE_RETRY_PROFILE, errorMessage: "rate_limit_exceeded" },
		{ route: "tier1-in-turn", retryProfile: undefined, errorMessage: "rate_limit_exceeded: retry-after-ms: 1000" },
	])("moves a $route 429 to the fallback once the wait budget is spent", async ({ retryProfile, errorMessage }) => {
		const harness = await open(retryProfile ? { retryProfile } : {});
		harness.setResponses(
			Array.from({ length: 12 }, (): FauxResponseFactory => (context, options, state, model) => {
				if (model.id !== "faux-1") return fauxAssistantMessage("fallback answer");
				return failsAfter(SLOW_FAILURE_MS, errorMessage)(context, options, state, model);
			}),
		);

		await runTurn(harness);

		expect(calledModels(harness)).toEqual(["faux-1", "faux-1", "faux-2"]);
		expect(harness.eventsOfType("agent_end").map((event) => event.willRetry)).toEqual([true, true, false]);
	});

	it.each([
		{ route: "after-turn-budget", retryProfile: KIMI_CODE_RETRY_PROFILE, errorMessage: "rate_limit_exceeded" },
		{ route: "tier1-in-turn", retryProfile: undefined, errorMessage: "rate_limit_exceeded: retry-after-ms: 1000" },
	])("keeps a $route 429 on the same model when the only fallback refuses the switch", async (route) => {
		const harness = await open({
			models: [
				{ id: "faux-1", contextWindow: 200_000 },
				{ id: "faux-2", contextWindow: 5_120 },
			],
			...(route.retryProfile ? { retryProfile: route.retryProfile } : {}),
		});
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "context ".repeat(3_000) }],
			timestamp: Date.now(),
		});
		harness.setResponses([
			failsAfter(SLOW_FAILURE_MS, route.errorMessage),
			failsAfter(SLOW_FAILURE_MS, route.errorMessage),
			fauxAssistantMessage("primary answer"),
		]);

		await runTurn(harness);

		expect(harness.eventsOfType("model_change_rejected").map((event) => event.model.id)).toEqual(["faux-2"]);
		expect(calledModels(harness)).toEqual(["faux-1", "faux-1", "faux-1"]);
		expect(harness.eventsOfType("agent_end").map((event) => event.willRetry)).toEqual([true, true, false]);
	});

	it("uses the default wait budget when the configured one is not finite", async () => {
		// JSON has no Infinity, but a number past the double range parses to it.
		const harness = await open({
			fileSettings: true,
			settingsContent: `{"retry":{"enabled":true,"maxSameModelWaitMs":1e999,"fallbackChains":{"${primary}":["${fallback}"]}}}`,
		});
		harness.setResponses(Array.from({ length: 8 }, () => silentPrimaryOnly));

		expect(await runTurn(harness)).toBe(STREAM_START_MS);
	});

	it("does not count a tool that outlasts the wait budget as attempt time", async () => {
		const slowTool: AgentTool = {
			name: "slow",
			label: "Slow",
			description: "Runs longer than the wait budget",
			parameters: Type.Object({}),
			execute: async () => {
				await waitOnClock(STREAM_START_MS * 2);
				return { content: [{ type: "text", text: "done" }], details: {} };
			},
		};
		const harness = await open({ tools: [slowTool] });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("slow", {})], { stopReason: "toolUse" }),
			failsAfter(0, OVERLOADED),
			fauxAssistantMessage("primary answer"),
		]);

		await runTurn(harness);

		expect(calledModels(harness)).toEqual(["faux-1", "faux-1", "faux-1"]);
		expect(getAssistantTexts(harness).at(-1)).toBe("primary answer");
	});
});
