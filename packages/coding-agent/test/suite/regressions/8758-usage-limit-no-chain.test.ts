/**
 * senpi#8758: a spent OpenAI account ended every turn of a GPT-6.3 Astra session for hours. No shipped chain
 * governed the model, so the walk stopped at `no_chain` (a debug line) and nothing told an operator.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSettledEvent } from "../../../src/core/extensions/types.ts";
import { RetryFallbackController } from "../../../src/core/retry-fallback/controller.ts";
import { SelectorCooldowns } from "../../../src/core/retry-fallback/cooldown.ts";
import { DEFAULT_FALLBACK_CHAINS } from "../../../src/core/retry-fallback/settings.ts";
import { createHarness, type Harness } from "../harness.ts";

const USAGE_LIMIT =
	'429 {"type":"usage_limit_reached","message":"The usage limit has been reached","plan_type":"pro","resets_in_seconds":558416}';

const astra63 = getModel("openai", "gpt-6.3-astra" as never) as Model<Api>;
const models: Model<Api>[] = [
	astra63,
	getModel("openai", "gpt-6.2-astra" as never) as Model<Api>,
	getModel("anthropic", "claude-opus-5-5" as never) as Model<Api>,
];

describe("a GPT Astra session on a spent account steps to another vendor (senpi#8758)", () => {
	it("leaves the spent account for Opus 5.5 through the shipped chain", async () => {
		const switches: string[] = [];
		let current: { model: Model<Api> } = { model: astra63 };
		const controller = new RetryFallbackController({
			getSettings: () => ({ modelFallback: true, revertPolicy: "turn", chains: DEFAULT_FALLBACK_CHAINS }),
			registry: {
				find: (provider, id) => models.find((model) => model.provider === provider && model.id === id),
				getAll: () => models,
			},
			cooldowns: new SelectorCooldowns(() => 0),
			logger: { debug: () => {}, info: () => {}, warn: () => {} },
			switchModel: async (model, thinking) => {
				switches.push(`${model.provider}/${model.id}:${thinking}`);
				current = { model };
			},
			emit: () => {},
			getCurrentSelector: () => current,
			isAuthAvailable: () => true,
		});

		expect(await controller.tryFallback("billing", { errorMessage: USAGE_LIMIT })).toBe(true);

		expect(switches.map((selector) => selector.split(":")[0])).toEqual(["anthropic/claude-opus-5-5"]);
	});
});

describe("a usage limit on a model no chain governs is reported (senpi#8758)", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	async function session(onSettled: (event: AgentSettledEvent) => void): Promise<Harness> {
		const harness = await createHarness({
			models: [{ id: "faux-1" }],
			extensionFactories: [(pi) => void pi.on("agent_settled", onSettled)],
			settings: { retry: { enabled: true, maxRetries: 0, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		return harness;
	}

	it("emits retry_fallback_unavailable once and settles the run as exhausted", async () => {
		const settled: AgentSettledEvent[] = [];
		const harness = await session((event) => settled.push(event));
		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: USAGE_LIMIT })]);

		await harness.session.prompt("start");

		const unavailable = harness.eventsOfType("retry_fallback_unavailable");
		expect(unavailable).toHaveLength(1);
		expect(unavailable[0]).toMatchObject({ model: "faux/faux-1", error: USAGE_LIMIT });
		expect(unavailable[0]?.resetAt).toBeGreaterThan(Date.now());
		expect(settled.at(-1)?.fallbackExhausted).toBeDefined();
	});

	it("stays quiet for a transient outage, which retries the same model", async () => {
		const harness = await session(() => {});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 503: upstream unavailable" }),
		]);

		await harness.session.prompt("start");

		expect(harness.eventsOfType("retry_fallback_unavailable")).toHaveLength(0);
	});
});
