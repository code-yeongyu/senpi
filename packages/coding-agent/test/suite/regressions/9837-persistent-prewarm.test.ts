import { afterEach, expect, it } from "vitest";
import { cleanupPrewarmHarnesses, createPrewarmHarness, within } from "../prompt-cache-prewarm-harness.ts";

afterEach(cleanupPrewarmHarnesses);

it.each([
	["high", "persistent", "persistent"],
	["persistent", "high", "high"],
	["high", "medium", "high"],
] as const)("prewarms a resumed Astra session with baseline %s and live level %s", async (baseline, live, expected) => {
	const { harness, warmCalled } = await createPrewarmHarness(async () => ({ supported: false }));
	await harness.session.bindExtensions({});
	const state = harness.agent.state;
	state.model = {
		...harness.getModel(),
		id: "gpt-6.3-astra",
		api: "openai-responses",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		compat: { supportsConfigurationUpdate: true },
	};
	state.reasoningBaseline = baseline;
	state.thinkingLevel = live;
	harness.session.recordUserActivity("draft");
	const call = await within(warmCalled, "the prefix request");
	expect(call.model.id).toBe("gpt-6.3-astra");
	expect(call.options?.reasoning).toBe(expected);
});
