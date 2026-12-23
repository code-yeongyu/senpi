import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

// senpi#9495: a short named wait is served on the main model, a longer one switches to a configured fallback, and
// without a fallback the turn waits up to 30 minutes. The clock is fake from the moment the wait is announced.
const MINUTE = 60_000;
const overloaded = (waitMs: number) => `503 overloaded_error (retry-after-ms: ${waitMs})`;
const rateLimited = (waitMs: number) => `HTTP 429: rate_limit_error (retry-after-ms: ${waitMs})`;

describe("how long a turn waits for a server that names its wait (senpi#9495)", () => {
	const harnesses: Harness[] = [];
	afterEach(async () => {
		vi.useRealTimers();
		while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	});

	async function start(errorMessage: string, withFallback: boolean) {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: {
				retry: {
					enabled: true,
					maxRetries: 3,
					baseDelayMs: 1,
					fallbackChains: withFallback ? { "faux/faux-1": ["faux/faux-2"] } : { "*": [] },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage }),
			fauxAssistantMessage("answer"),
		]);
		// The session arms the wait's timer right after it announces the wait.
		const announced = new Promise<number>((resolve) => {
			harness.session.subscribe((event) => {
				if (event.type !== "auto_retry_start" || event.delayMs === 0) return;
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
				resolve(event.delayMs);
			});
		});
		let settled = false;
		const turn = harness.session.prompt("hello").finally(() => {
			settled = true;
		});
		const finish = async () => {
			while (!settled) await vi.advanceTimersByTimeAsync(1);
			await turn;
		};
		const models = () => harness.faux.getCallLog().map((call) => call.modelId);
		return { harness, announced, turn, finish, models };
	}

	it.each([
		["a 503", overloaded(10 * MINUTE)],
		["a 429", rateLimited(10 * MINUTE)],
	])("without a fallback, waits the 10 minutes %s names and succeeds", async (_name, errorMessage) => {
		const { harness, announced, finish, models } = await start(errorMessage, false);

		expect(await announced).toBe(10 * MINUTE);
		await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
		expect(models()).toEqual(["faux-1"]);
		await finish();

		expect(models()).toEqual(["faux-1", "faux-1"]);
		expect(harness.eventsOfType("agent_end").map((event) => event.willRetry)).toEqual([true, false]);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([true]);
	});

	it.each([
		["a 503", overloaded(45 * MINUTE)],
		["a 429", rateLimited(45 * MINUTE)],
	])("without a fallback, stops at once on the 45 minutes %s names and says until when", async (_name, message) => {
		const { harness, turn, models } = await start(message, false);

		await turn;

		expect(models()).toEqual(["faux-1"]);
		expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.finalError)).toEqual([
			expect.stringMatching(/asked to wait 2700s \(until .*\d:\d\d.*\)/),
		]);
	});

	it.each([
		["a 503", overloaded(10 * MINUTE)],
		["a 429", rateLimited(10 * MINUTE)],
	])("with a fallback, switches at once on the 10 minutes %s names", async (_name, message) => {
		const { harness, turn, models } = await start(message, true);

		await turn;

		expect(models()).toEqual(["faux-1", "faux-2"]);
		expect(harness.eventsOfType("auto_retry_start").map((event) => event.delayMs)).toEqual([0]);
	});

	it("with a fallback, still waits for the main model when the wait is short", async () => {
		const { harness, announced, finish, models } = await start(overloaded(MINUTE / 2), true);

		expect(await announced).toBe(MINUTE / 2);
		await vi.advanceTimersByTimeAsync(MINUTE / 2 - 1);
		expect(models()).toEqual(["faux-1"]);
		await finish();

		expect(models()).toEqual(["faux-1", "faux-1"]);
		expect(harness.eventsOfType("retry_fallback_applied")).toEqual([]);
	});
});
