/**
 * A session opened with an explicitly empty fallback designation (`open_session.retryFallback` or
 * an SDK `applyOverrides` carrying `retry.fallbackChains: {}`) resolved ZERO chains: the override
 * layer replaced the settings-file chain map wholesale, and whole-policy resolution started from an
 * empty base. The first usage limit then ended the turn with `no_fallback_for_limit` while sibling
 * sessions without the designation fell back on the identical error. An empty designation names no
 * chain, so it now resolves like no designation at all: the configured chains govern.
 */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { applyRetryFallbackProfile } from "../../../src/core/agent-session-runtime.ts";
import { registerFallbackModels } from "../fallback-provider-fixture.ts";
import { createHarness, type Harness } from "../harness.ts";

const primary = "faux/faux-1";
const fallback = "other-faux/faux-2";

describe("an empty session chain designation inherits the configured chains", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it("#given a configured chain and an empty designation #when a usage limit fails the primary #then the fallback answers the turn", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			fallbackNow: () => 0,
			settings: {
				retry: {
					enabled: true,
					maxRetries: 0,
					baseDelayMs: 1,
					fallbackChains: { [primary]: [fallback] },
				},
			},
		});
		harnesses.push(harness);
		registerFallbackModels(harness, "other-faux", ["faux-2"]);
		applyRetryFallbackProfile(harness.settingsManager, { modelFallback: true, fallbackChains: {} });
		harness.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: '429 {"type":"usage_limit_reached","message":"The usage limit has been reached"}',
			}),
			fauxAssistantMessage("fallback answer"),
		]);

		await harness.session.prompt("hello");

		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual(["faux-1", "faux-2"]);
		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(1);
	});
});
