import { type AssistantMessage, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

const primary = "faux/faux-1";
const fallback = "faux/faux-2";

type Deferred = {
	promise: Promise<void>;
	resolve: () => void;
};

type ContinuationInternals = {
	readonly _failedResponse: AssistantMessage | undefined;
	_isAgentRunActive: boolean;
	_retryPromise: Promise<void> | undefined;
	_revalidateScheduledContinuationAdmission(): Promise<void>;
};

type SessionWorkBarrier = {
	readonly hasActiveWork: boolean;
};

function createDeferred(): Deferred {
	let resolve: (() => void) | undefined;
	const promise = new Promise<void>((next) => {
		resolve = next;
	});
	if (!resolve) throw new Error("Deferred resolver was not initialized");
	return { promise, resolve };
}

async function settleWithin<T>(promise: Promise<T>, label: string): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	const timeoutFailure = new Promise<never>((_resolve, reject) => {
		timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 1_000);
	});
	try {
		return await Promise.race([promise, timeoutFailure]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

describe("retry fallback continuation revalidation", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("treats a concurrent low-level prompt as a benign retry-continuation takeover", async () => {
		const revalidationStarted = createDeferred();
		const releaseRevalidation = createDeferred();
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 } },
		});
		harnesses.push(harness);
		const internals = harness.session as unknown as ContinuationInternals;
		vi.spyOn(internals, "_revalidateScheduledContinuationAdmission").mockImplementation(async () => {
			revalidationStarted.resolve();
			await releaseRevalidation.promise;
		});
		const sessionWorkBarrier = Reflect.get(harness.session, "_sessionWorkBarrier") as SessionWorkBarrier;
		const continuationErrors: string[] = [];
		const settledStreamingStates: boolean[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "continuation_error") continuationErrors.push(event.errorMessage);
			if (event.type === "agent_settled") settledStreamingStates.push(harness.agent.state.isStreaming);
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Request timed out." }),
			fauxAssistantMessage("low-level prompt won admission"),
			fauxAssistantMessage("retry continuation must not run"),
		]);

		const sessionPrompt = harness.session.prompt("original request");
		await revalidationStarted.promise;
		const barrierWasClaimed = sessionWorkBarrier.hasActiveWork;
		const lowLevelPrompt = harness.agent.prompt("concurrent low-level prompt");
		expect(harness.agent.state.isStreaming).toBe(true);
		releaseRevalidation.resolve();

		await Promise.all([sessionPrompt, lowLevelPrompt]);
		await harness.session.waitForSettledSessionWork();

		expect(barrierWasClaimed).toBe(true);
		expect(continuationErrors).toEqual([]);
		expect(settledStreamingStates).toEqual([false]);
		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([true]);
		expect(internals._isAgentRunActive).toBe(false);
		expect(internals._retryPromise).toBeUndefined();
		expect(harness.session.isStreaming).toBe(false);
		expect(harness.agent.state.isStreaming).toBe(false);
	});

	it("settles a fallback retry when continuation admission rejects before agent.continue", async () => {
		const providerStarted = createDeferred();
		const releaseProvider = createDeferred();
		const revalidationError = new Error("fallback model/context admission rejected");
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: {
				retry: { enabled: true, maxRetries: 0, baseDelayMs: 1, fallbackChains: { [primary]: [fallback] } },
			},
		});
		harnesses.push(harness);
		const internals = harness.session as unknown as ContinuationInternals;
		const revalidate = vi
			.spyOn(internals, "_revalidateScheduledContinuationAdmission")
			.mockRejectedValue(revalidationError);
		const continueSpy = vi.spyOn(harness.session.agent, "continue");
		const continuationError = new Promise<string>((resolve) => {
			harness.session.subscribe((event) => {
				if (event.type === "continuation_error") resolve(event.errorMessage);
			});
		});
		harness.setResponses([
			async () => {
				providerStarted.resolve();
				await releaseProvider.promise;
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
			},
			fauxAssistantMessage("fallback provider must not run"),
		]);

		const prompt = harness.session.prompt("retry fallback continuation admission");
		await providerStarted.promise;
		await harness.session.followUp("retain queued fallback continuation");
		releaseProvider.resolve();

		const [promptResult, terminalError] = await settleWithin(
			Promise.all([prompt, continuationError]),
			"fallback continuation terminal settlement",
		);

		expect(promptResult).toBeUndefined();
		expect(revalidate).toHaveBeenCalledTimes(1);
		expect(continueSpy).not.toHaveBeenCalled();
		expect(terminalError).toBe("Failed to continue queued messages: fallback model/context admission rejected");
		expect(internals._isAgentRunActive).toBe(false);
		expect(internals._retryPromise).toBeUndefined();
		expect(harness.session.isRetrying).toBe(false);
		expect(harness.session.getFollowUpMessages()).toEqual(["retain queued fallback continuation"]);
		expect(harness.session.agent.hasQueuedMessages()).toBe(true);
		expect(harness.faux.state.callCount).toBe(1);

		// senpi#9233: a rejected admission ends this retry without spending the next turn's budget.
		await harness.session.waitForSettledSessionWork();
		expect.soft(harness.session.retryAttempt).toBe(0);
		expect.soft(harness.session.retryWait).toBeUndefined();
		// A queued continuation can reach virtual model routing without a fresh prompt.
		expect(internals._failedResponse).toBeUndefined();
		expect
			.soft(harness.eventsOfType("auto_retry_end"))
			.toEqual([{ type: "auto_retry_end", success: false, attempt: 1, finalError: revalidationError.message }]);

		const terminalEvents = harness.events
			.map((event) => event.type)
			.filter((type) => type === "auto_retry_end" || type === "continuation_error" || type === "agent_settled");
		expect(terminalEvents).toEqual(["auto_retry_end", "continuation_error", "agent_settled"]);

		revalidate.mockRestore();
		harness.session.clearQueue();
		harness.settingsManager.applyOverrides({ retry: { maxRetries: 1, fallbackChains: {} } });
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("recovered"),
		]);
		await harness.session.prompt("new turn");
		expect(harness.eventsOfType("auto_retry_start").map((event) => event.attempt)).toEqual([1, 1]);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([false, true]);
	});
});
