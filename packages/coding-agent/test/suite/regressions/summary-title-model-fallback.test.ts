import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { applyRetryFallbackProfile } from "../../../src/core/agent-session-runtime.ts";
import type { SessionRetryReason } from "../../../src/core/retry-fallback/session-reasons.ts";
import { assistantMsg, userMsg } from "../../utilities.ts";
import { registerFallbackModels } from "../fallback-provider-fixture.ts";
import { createHarness, type Harness } from "../harness.ts";

const OUTAGE = "503 upstream_unavailable";
const failed = (errorMessage: string) => fauxAssistantMessage("", { stopReason: "error", errorMessage });

describe("branch summaries and session titles use the model fallback chain", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	async function harnessWithFallback(retryReasons?: readonly SessionRetryReason[], autoTitleSessions = false) {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			autoTitleSessions,
			settings: {
				retry: { enabled: true, maxRetries: 0, baseDelayMs: 1 },
				compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 0 },
			},
		});
		harnesses.push(harness);
		registerFallbackModels(harness, "other-faux", ["faux-2"]);
		applyRetryFallbackProfile(harness.session.settingsManager, {
			modelFallback: true,
			fallbackChains: { "faux/faux-1": ["other-faux/faux-2"] },
			...(retryReasons === undefined ? {} : { retryReasons }),
		});
		return harness;
	}

	async function leaveBranch(harness: Harness) {
		const target = harness.sessionManager.appendMessage(userMsg("first branch"));
		harness.sessionManager.appendMessage(assistantMsg("first reply"));
		harness.sessionManager.appendMessage(userMsg("abandoned work"));
		harness.sessionManager.appendMessage(assistantMsg("abandoned reply"));
		return harness.session.navigateTree(target, { summarize: true });
	}

	const modelsAsked = (harness: Harness) => harness.faux.getCallLog().map((call) => call.modelId);

	it("summarizes a branch with the fallback model when the session's model fails", async () => {
		const harness = await harnessWithFallback();
		harness.setResponses([failed(OUTAGE), fauxAssistantMessage("summary by the fallback")]);

		const result = await leaveBranch(harness);

		expect(result.summaryEntry?.summary).toContain("summary by the fallback");
		expect(modelsAsked(harness)).toEqual(["faux-1", "faux-2"]);
		expect(harness.session.model?.id).toBe("faux-1");
	});

	it("reports the last model's error when every model fails, and leaves the branch where it was", async () => {
		const harness = await harnessWithFallback();
		harness.setResponses([failed(OUTAGE), failed("503 the fallback is down too")]);

		await expect(leaveBranch(harness)).rejects.toThrow("the fallback is down too");
	});

	it("asks no further model once the title is aborted, also when the provider answers the abort with an error", async () => {
		const harness = await harnessWithFallback(undefined, true);
		harness.setResponses([fauxAssistantMessage("the answer")]);
		const answer = harness.session.agent.streamFunction;
		const asked: string[] = [];
		harness.session.agent.streamFunction = (model, context, options) => {
			asked.push(model.id);
			if (asked.length === 1) return answer(model, context, options);
			void harness.session.abort();
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "error", reason: "error", error: failed(OUTAGE) });
			return stream;
		};

		await harness.session.prompt("Explain how the parser handles nested quotes");
		await harness.session.waitForIdle();

		expect(asked).toEqual(["faux-1", "faux-1"]);
		expect(harness.sessionManager.getSessionName()).toBeUndefined();
	});

	it("stays on the session's model when the session's own reasons exclude the failure", async () => {
		const harness = await harnessWithFallback(["rate_limit"]);
		harness.setResponses([failed(OUTAGE), fauxAssistantMessage("must not be asked")]);

		await expect(leaveBranch(harness)).rejects.toThrow(OUTAGE);
		expect(modelsAsked(harness)).toEqual(["faux-1"]);
	});

	it.each([
		["a plain status", OUTAGE],
		["a JSON body", '503: {"type":"error","error":{"type":"api_error","message":"down"}}'],
	])(
		"moves on for a listed server_error, given as %s, in a summary, a title and a compaction",
		async (_form, outage) => {
			const summary = await harnessWithFallback(["server_error"]);
			summary.setResponses([failed(outage), fauxAssistantMessage("summary by the fallback")]);
			expect((await leaveBranch(summary)).summaryEntry?.summary).toContain("summary by the fallback");

			const title = await harnessWithFallback(["server_error"], true);
			title.setResponses([
				fauxAssistantMessage("the answer"),
				failed(outage),
				fauxAssistantMessage("<title>Named by the fallback</title>"),
			]);
			await title.session.prompt("Explain how the parser handles nested quotes");
			expect(title.sessionManager.getSessionName()).toBe("Named by the fallback");

			const compaction = await harnessWithFallback(["server_error"]);
			compaction.setResponses([
				fauxAssistantMessage("first answer"),
				fauxAssistantMessage("second answer"),
				failed(outage),
				fauxAssistantMessage("compacted by the fallback"),
				fauxAssistantMessage("compacted by the fallback"),
			]);
			await compaction.session.prompt("first ".repeat(400));
			await compaction.session.prompt("second ".repeat(400));
			await compaction.session.compact();
			expect(modelsAsked(compaction).slice(2, 4)).toEqual(["faux-1", "faux-2"]);
		},
	);

	it("titles a session with the fallback model when the session's model fails the title", async () => {
		const harness = await harnessWithFallback(undefined, true);
		harness.setResponses([
			fauxAssistantMessage("the answer"),
			failed(OUTAGE),
			fauxAssistantMessage("<title>Named by the fallback</title>"),
		]);

		await harness.session.prompt("Explain how the parser handles nested quotes");

		expect(harness.sessionManager.getSessionName()).toBe("Named by the fallback");
		expect(modelsAsked(harness)).toEqual(["faux-1", "faux-1", "faux-2"]);
	});
});
