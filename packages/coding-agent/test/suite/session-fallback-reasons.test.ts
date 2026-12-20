import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { applyRetryFallbackProfile } from "../../src/core/agent-session-runtime.ts";
import { sessionRetryFallbackError } from "../../src/modes/rpc/rpc-input-validation.ts";
import { registerFallbackModels } from "./fallback-provider-fixture.ts";
import { createHarness } from "./harness.ts";

const profile = {
	modelFallback: true,
	fallbackChains: { "faux/faux-1": ["other-faux/faux-2"] },
	retryReasons: ["rate_limit", "overloaded", "server_error"],
} as const;

it("rejects unknown fallback reasons instead of widening a session policy", () => {
	expect(sessionRetryFallbackError(profile)).toBeUndefined();
	expect(sessionRetryFallbackError({ ...profile, retryReasons: ["anything"] })).toBeDefined();
});

// senpi#9078: promising a retry the session filter will reject strands a waiting client.
it("reports a policy refusal as terminal under an outage-only session profile", async () => {
	const harness = await createHarness({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
	try {
		registerFallbackModels(harness, "other-faux", ["faux-2"]);
		applyRetryFallbackProfile(harness.session.settingsManager, profile);
		harness.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "Claude refused this request (reasoning_extraction)",
			}),
		]);
		await harness.session.prompt("hello");
		expect(harness.eventsOfType("agent_end")).toMatchObject([
			{ willRetry: false, failure: { category: "policy_refusal" } },
		]);
	} finally {
		harness.cleanup();
	}
});

it.each([
	["billing error: insufficient_quota", false],
	["429 insufficient_quota", false],
	["429 rate_limit_error", true],
	["503 Service Unavailable", true],
	["overloaded_error", true],
	["401 Unauthorized", false],
] as const)("limits switches for %s", async (errorMessage, switches) => {
	const harness = await createHarness({
		models: [{ id: "faux-1" }, { id: "faux-2" }],
		settings: { retry: { enabled: true, maxRetries: 0, baseDelayMs: 1 } },
	});
	try {
		registerFallbackModels(harness, "other-faux", ["faux-2"]);
		applyRetryFallbackProfile(harness.session.settingsManager, profile);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage }),
			fauxAssistantMessage("fallback answer"),
		]);
		await harness.session.prompt("hello");
		const calls = harness.faux.getCallLog().map((call) => call.modelId);
		expect(calls).toEqual(switches ? ["faux-1", "faux-2"] : ["faux-1"]);
	} finally {
		harness.cleanup();
	}
});
