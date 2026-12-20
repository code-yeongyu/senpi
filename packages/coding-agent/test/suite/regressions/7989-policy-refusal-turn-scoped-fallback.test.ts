import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe as suite, expect, it } from "vitest";
import type { FallbackRevertPolicy } from "../../../src/core/retry-fallback/settings.ts";
import { registerFallbackModels } from "../fallback-provider-fixture.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness, getAssistantTexts, getMessageText, type Harness, type HarnessOptions } from "../harness.ts";

// senpi#7989, LEAD acceptance: "one refused turn never blocks the next message in the same session."
// A terminal refusal leaves the model context of every later request (also when an
// earlier engine recorded the file); every outage fallback ends with its turn unless a staying policy is opted into.
const primary = "faux/faux-1";
const fallback = "other-faux/faux-2";
const switched = expect.stringMatching(/^user:\[model fallback\]/);
const reverted = expect.stringMatching(/^user:\[model fallback ended\]/);

const POLICY_REFUSALS = [
	["a typed refusal stop", { errorMessage: "The model refused", stopDetails: { type: "refusal" as const } }],
	["an untyped safeguards error", { errorMessage: "Cyber safeguards flagged this message. (invalid_request)" }],
	["an SDK block", { errorMessage: "Claude refused this request (reasoning_extraction): blocked" }],
] as const;

function failure(errorMessage: string) {
	return fauxAssistantMessage("", { stopReason: "error", errorMessage });
}

// A refusal used to fall back only while the same-model retry budget allowed one more attempt.
async function harnessWithChain(
	revertPolicy?: FallbackRevertPolicy,
	maxRetries = 0,
	resume: Pick<HarnessOptions, "sessionManager" | "restoreSessionContext"> = {},
): Promise<Harness> {
	const harness = await createHarness({
		...resume,
		models: [{ id: "faux-1" }, { id: "faux-2" }],
		fallbackNow: () => 0,
		settings: {
			retry: {
				enabled: true,
				maxRetries,
				baseDelayMs: 1,
				fallbackChains: { [primary]: [fallback] },
				...(revertPolicy === undefined ? {} : { fallbackRevertPolicy: revertPolicy }),
			},
		},
	});
	registerFallbackModels(harness, "other-faux", ["faux-2"]);
	return harness;
}

function describe(message: { role: string }): string {
	return `${message.role}:${getMessageText(message)}`;
}

/** Every message each provider request carried, so a replayed refused input or reply shows. */
function requests(harness: Harness): { model: string; messages: string[] }[] {
	return harness.faux
		.getCallLog()
		.map((call) => ({ model: call.modelId, messages: call.context.messages.map(describe) }));
}

suite("senpi#7989 policy refusals and turn-scoped fallback", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	// senpi#9078: only a terminal refusal excludes the input from later context.
	for (const [label, refusal] of POLICY_REFUSALS) {
		it(`tries a different model immediately and keeps the recovered exchange (${label})`, async () => {
			const harness = await harnessWithChain("cooldown-expiry", 3);
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("discard partial", { stopReason: "error", ...refusal }),
				fauxAssistantMessage("answer"),
				fauxAssistantMessage("next"),
			]);
			await harness.session.prompt("question");
			await harness.session.prompt("follow up");
			expect(requests(harness)).toEqual([
				{ model: "faux-1", messages: ["user:question"] },
				{ model: "faux-2", messages: ["user:question", switched] },
				{ model: "faux-1", messages: ["user:question", switched, "assistant:answer", reverted, "user:follow up"] },
			]);
			expect(harness.eventsOfType("auto_retry_start")).toMatchObject([{ delayMs: 0 }]);
			expect(harness.eventsOfType("retry_fallback_applied")).toMatchObject([{ reason: "refusal" }]);
			expect(
				(await harness.sessionManager.buildSessionProjection()).messages
					.filter((m) => m.role !== "custom")
					.map(describe),
			).toEqual(["user:question", "assistant:answer", "user:follow up", "assistant:next"]);
		});

		it(`one refused turn without a chain never blocks the next message (${label})`, async () => {
			const harness = await createHarness({
				models: [{ id: "faux-1" }, { id: "faux-2" }],
				settings: { retry: { enabled: true, maxRetries: 3, fallbackChains: {} } },
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("", { stopReason: "error", ...refusal }),
				fauxAssistantMessage("hello back"),
			]);

			await harness.session.prompt("flagged request");
			await harness.session.prompt("hello");

			const entries = await harness.sessionManager.getEntries();
			// Resume and compaction both start from the session projection.
			const projection = await harness.sessionManager.buildSessionProjection();
			expect({
				requests: requests(harness),
				answer: getAssistantTexts(harness).at(-1),
				applied: harness.eventsOfType("retry_fallback_applied"),
				retries: harness.eventsOfType("auto_retry_start"),
				modelChanges: entries.filter((entry) => entry.type === "model_change"),
				failure: harness.eventsOfType("agent_end")[0]?.failure?.category,
				projected: projection.messages.map(describe),
				transcript: entries.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "user" ? [getMessageText(entry.message)] : [],
				),
			}).toEqual({
				requests: [
					{ model: "faux-1", messages: ["user:flagged request"] },
					{ model: "faux-1", messages: ["user:hello"] },
				],
				answer: "hello back",
				applied: [],
				retries: [],
				modelChanges: [],
				failure: "policy_refusal",
				projected: ["user:hello", "assistant:hello back"],
				transcript: ["flagged request", "hello"],
			});
		});
	}

	it.each(["Cyber safeguards flagged this message.", "400 invalid_request_error: unsupported option"])(
		"does not wrap to a refused primary after exhaustion: %s (senpi#9078)",
		async (lastError) => {
			const harness = await harnessWithChain();
			harnesses.push(harness);
			harness.setResponses([
				failure("Claude refused this request (reasoning_extraction): blocked"),
				failure(lastError),
				fauxAssistantMessage("next"),
			]);
			await harness.session.prompt("question");
			expect(harness.eventsOfType("agent_end").at(-1)?.failure?.category).toBe("policy_refusal");
			await harness.session.prompt("hello");
			expect(requests(harness)).toEqual([
				{ model: "faux-1", messages: ["user:question"] },
				{ model: "faux-2", messages: ["user:question", switched] },
				{ model: "faux-1", messages: [switched, reverted, "user:hello"] },
			]);
		},
	);

	it("recovers a session file an earlier engine left stuck on a refusal: same model, refused turns out of context", async () => {
		const writer = await createHarness({ models: [{ id: "faux-1" }, { id: "faux-2" }], persistSession: true });
		harnesses.push(writer);
		const recorded = writer.sessionManager;
		const safetyBlock = "Cyber safeguards flagged this message. (invalid_request)";
		const failed = (model: string) => ({
			...fauxAssistantMessage("", { stopReason: "error" as const, errorMessage: safetyBlock }),
			provider: model === "faux-1" ? "faux" : "other-faux",
			model,
		});
		recorded.appendMessage({ role: "user", content: "earlier question", timestamp: 1 });
		recorded.appendMessage({ ...fauxAssistantMessage("earlier answer"), provider: "faux", model: "faux-1" });
		recorded.appendMessage({ role: "user", content: "flagged request", timestamp: 3 });
		recorded.appendMessage(failed("faux-1"));
		recorded.appendModelChange("other-faux", "faux-2", "fallback", "faux", "faux-1");
		recorded.appendMessage(failed("faux-2"));
		recorded.appendMessage({ role: "user", content: "hello", timestamp: 6 });
		recorded.appendMessage(failed("faux-2"));
		const file = recorded.getSessionFile();
		if (!file) throw new Error("expected a session file");

		const reopened = SessionManager.open(file);
		const restored = await reopened.buildSessionContext();
		const harness = await harnessWithChain(undefined, 3, { sessionManager: reopened, restoreSessionContext: true });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("hello back")]);

		await harness.session.prompt("hello");

		expect({
			model: restored.model,
			requests: requests(harness),
			answer: getAssistantTexts(harness).at(-1),
		}).toEqual({
			model: { provider: "faux", modelId: "faux-1" },
			requests: [
				{
					model: "faux-1",
					messages: ["user:earlier question", "assistant:earlier answer", "user:hello"],
				},
			],
			answer: "hello back",
		});
	});

	it("keeps a transient fallback for its turn only, then starts the next turn on the chosen model", async () => {
		const harness = await harnessWithChain();
		harnesses.push(harness);
		harness.setResponses([
			failure("overloaded_error"),
			fauxAssistantMessage("fallback answer"),
			fauxAssistantMessage("primary answer"),
		]);

		await harness.session.prompt("first");
		await harness.session.prompt("second");

		expect({
			models: requests(harness).map((request) => request.model),
			applied: harness.eventsOfType("retry_fallback_applied").map(({ reason, scope }) => ({ reason, scope })),
			reverted: harness.eventsOfType("retry_fallback_reverted").map(({ from, to }) => [from, to]),
		}).toEqual({
			models: ["faux-1", "faux-2", "faux-1"],
			applied: [{ reason: "transient", scope: "turn" }],
			reverted: [[fallback, primary]],
		});
	});

	const BILLING = "400 invalid_request_error: Your credit balance is too low to access the API.";
	const POOL_BLOCKED =
		"All Claude accounts for anthropic-subscription are currently blocked (rate limit or auth errors).";
	for (const [label, errorMessage] of [
		["a billing failure", BILLING],
		["an account-pool refusal", POOL_BLOCKED],
	] as const) {
		it(`ends ${label} fallback with its turn by default`, async () => {
			const harness = await harnessWithChain();
			harnesses.push(harness);
			harness.setResponses([
				failure(errorMessage),
				fauxAssistantMessage("fallback"),
				fauxAssistantMessage("primary"),
			]);

			await harness.session.prompt("first");
			await harness.session.prompt("second");

			expect(requests(harness).map((request) => request.model)).toEqual(["faux-1", "faux-2", "faux-1"]);
			expect(harness.eventsOfType("retry_fallback_applied")).toMatchObject([{ scope: "turn" }]);
		});
	}

	it('keeps a billing fallback across turns when fallbackRevertPolicy opts into "cooldown-expiry"', async () => {
		const harness = await harnessWithChain("cooldown-expiry");
		harnesses.push(harness);
		harness.setResponses([
			failure(BILLING),
			fauxAssistantMessage("fallback"),
			fauxAssistantMessage("still fallback"),
		]);

		await harness.session.prompt("first");
		await harness.session.prompt("second");

		expect(requests(harness).map((request) => request.model)).toEqual(["faux-1", "faux-2", "faux-2"]);
		expect(harness.eventsOfType("retry_fallback_applied")).toMatchObject([{ reason: "billing", scope: "session" }]);
		expect(harness.eventsOfType("retry_fallback_reverted")).toEqual([]);
	});
});
