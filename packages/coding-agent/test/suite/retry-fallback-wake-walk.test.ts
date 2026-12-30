import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { registerFallbackModels } from "./fallback-provider-fixture.ts";
import { createHarness, getAssistantTexts } from "./harness.ts";

const rejected = () =>
	fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider rejected the request permanently" });

// senpi#3302: an idle monitor wake starts a walk without a user message.
it.each(["served", "exhausted"] as const)(
	"can reuse a fallback after the previous walk %s and the primary fails on an idle wake",
	async (previous) => {
		let now = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			fallbackNow: () => now,
			settings: {
				retry: {
					enabled: true,
					maxRetries: 0,
					fallbackChains: { "faux/faux-1": ["other-faux/faux-2"] },
					fallbackRevertPolicy: "cooldown-expiry",
				},
			},
		});
		registerFallbackModels(harness, "other-faux", ["faux-2"]);
		if (previous === "served") {
			harness.setResponses([rejected(), fauxAssistantMessage("first answer")]);
		} else {
			harness.setResponses([
				rejected(),
				() => {
					now += 6 * 60_000; // Let the head recover while the fallback is in flight.
					return fauxAssistantMessage("", { stopReason: "error", errorMessage: "You've hit your session limit" });
				},
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			]);
		}
		await harness.session.prompt("first");
		const calls = () => harness.faux.getCallLog().map((call) => call.modelId);
		const first = previous === "served" ? ["faux-1", "faux-2"] : ["faux-1", "faux-2", "faux-1"];
		expect(calls()).toEqual(first);
		now += 31 * 60_000;
		harness.setResponses([rejected(), fauxAssistantMessage("wake answer")]);

		const wake = { customType: "monitor", content: "continue", display: false };
		await harness.session.sendCustomMessage(wake, { triggerTurn: true });
		await harness.session.waitForIdle();

		expect(calls().slice(first.length)).toEqual(["faux-1", "faux-2"]);
		expect(getAssistantTexts(harness).at(-1)).toBe("wake answer");
		expect(harness.eventsOfType("retry_fallback_exhausted")).toHaveLength(previous === "served" ? 0 : 1);
	},
);
