import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/index.ts";
import { createHarness, getUserTexts, type Harness } from "../harness.ts";

function createAcceptedCompactionExtension() {
	return (pi: ExtensionAPI): void => {
		pi.on("session_before_compact", (event) => ({
			compaction: {
				summary: "accepted post-compaction regression summary",
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
			},
		}));
	};
}

function getRunAutoCompaction(harness: Harness) {
	const runAutoCompaction = Reflect.get(harness.session, "_runAutoCompaction");
	if (typeof runAutoCompaction !== "function") throw new Error("Expected AgentSession._runAutoCompaction");
	return (reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean> =>
		Promise.resolve(runAutoCompaction.call(harness.session, reason, willRetry));
}

describe("post-compaction queue ownership", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("surfaces a failed retry continuation while keeping input queued during the compaction", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 128_000, maxTokens: 64 }],
			settings: { compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 } },
			extensionFactories: [createAcceptedCompactionExtension()],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("seed context handled")]);
		await harness.session.prompt("seed continuation context ".repeat(40));
		const queued: Promise<unknown>[] = [];
		const continuationErrors: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_start") queued.push(harness.session.steer("must-remain-retryable"));
			const possibleFailure = event as { type: string; errorMessage?: string };
			if (possibleFailure.type === "continuation_error" && possibleFailure.errorMessage) {
				continuationErrors.push(possibleFailure.errorMessage);
			}
		});
		const continueSpy = vi
			.spyOn(harness.session.agent, "continue")
			.mockRejectedValueOnce(new Error("synthetic continuation launch failure"));

		const launched = await getRunAutoCompaction(harness)("threshold", true);
		await Promise.all(queued);
		await harness.session.waitForSettledSessionWork();

		expect(launched).toBe(true);
		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(harness.session.pendingMessageCount).toBe(1);
		expect(harness.session.agent.hasQueuedMessages()).toBe(true);
		// The seed prompt is the session's first user message, which compaction pins (oh-my-openagent#9570).
		expect(getUserTexts(harness)).toEqual(["seed continuation context ".repeat(40)]);
		expect(continuationErrors).toEqual(["Failed to continue queued messages: synthetic continuation launch failure"]);
	});
});
