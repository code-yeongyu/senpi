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
});
