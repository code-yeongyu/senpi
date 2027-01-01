// A router in front of a model may take less input than the model does. Its refusal states the number, and the next turns
// must be sized by it instead of being refused again (senpi#10143).
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { composeModelProvider } from "../../../src/core/provider-composer.ts";
import { modelsJsonFile } from "../../support/baseurl-override-fixture.ts";
import { createHarness, type Harness } from "../harness.ts";

const ROUTE_LIMIT = 50_000;

describe("senpi#10143: a route that takes less than the model", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	it("refuses once, and later turns compact before they reach its limit", async () => {
		const harness = await createHarness({
			models: [{ id: "gpt-6.3-astra", contextWindow: 600_000 }],
			settings: { compaction: { keepRecentTokens: 2_000 } },
		});
		harnesses.push(harness);
		let turn = 0;
		const refusedIn: number[] = [];
		const router = (context: Context) => {
			const tokens = Math.ceil(JSON.stringify(context.messages).length / 4);
			if (tokens <= ROUTE_LIMIT) return fauxAssistantMessage("answered");
			refusedIn.push(turn);
			return fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: `400: {"message":"Input exceeds maximum input tokens for codex/gpt-6.3-astra: estimated ${tokens} input tokens, max input ${ROUTE_LIMIT}. Reduce the prompt or route to a model with a larger input limit.","type":"invalid_request_error","code":"context_length_exceeded"}`,
			});
		};
		harness.setResponses(Array.from({ length: 200 }, () => router));

		for (turn = 1; turn <= 40; turn++) await harness.session.prompt(`turn ${turn} ${"word ".repeat(1_600)}`);

		expect(new Set(refusedIn).size).toBe(1);
		expect(harness.session.model?.contextWindow).toBe(ROUTE_LIMIT);
		expect(harness.session.getContextUsage()?.contextWindow).toBe(ROUTE_LIMIT);
		expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		expect(harness.eventsOfType("route_input_limit_learned")).toMatchObject([
			{ limit: ROUTE_LIMIT, previous: 600_000 },
		]);

		// Picking the model by hand asks the route again; a switch the session makes itself does not.
		const model = harness.getModel();
		await harness.session.setModel(model, { source: "fallback" });
		expect(harness.session.model?.contextWindow).toBe(ROUTE_LIMIT);
		await harness.session.setModel(model, { source: "command" });
		expect(harness.session.model?.contextWindow).toBe(600_000);
	});

	it.each([
		{ entry: { discoveredContextWindow: 272_000 }, window: 600_000, name: "an advertised window" },
		{
			entry: { discoveredContextWindow: 272_000, contextWindow: 256_000 },
			window: 256_000,
			name: "a configured window",
		},
	])("$name of GPT-6.3 Astra gives $window", ({ entry, window }) => {
		const models = modelsJsonFile({
			codex: {
				baseUrl: "http://router.test/v1",
				api: "openai-completions",
				apiKey: "key",
				models: [{ id: "gpt-6.3-astra", ...entry }],
			},
		});
		const provider = composeModelProvider("codex", undefined, models.config(), undefined, {
			exactCatalogWindow: () => 600_000,
		});
		models.remove();
		expect(provider.getModels()[0]).toMatchObject({ contextWindow: window });
	});
});
