import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createFallbackCircuitAccess, FallbackCircuitBreaker } from "../../src/core/retry-fallback/circuit.ts";
import { RetryFallbackController } from "../../src/core/retry-fallback/controller.ts";
import { SelectorCooldowns } from "../../src/core/retry-fallback/cooldown.ts";

const PROVIDER = "chatgpt-subscription";
const model = (id: string): Model<Api> => ({
	id,
	name: id,
	api: "openai-codex-responses",
	provider: PROVIDER,
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100_000,
	maxTokens: 4_096,
});
const base = model("gpt-6-luna");
const fast = model("gpt-6-luna-fast");
const BASE = `${PROVIDER}/${base.id}`;
const FAST = `${PROVIDER}/${fast.id}`;

// senpi#9580: a fast session's failures belong to the -fast rung, not to the standard tier after it.
describe("health of the -fast rung a fast session runs on", () => {
	it("#given the fast rung failed #when the provider names the base model in a later answer #then the failure is cleared", () => {
		const logger = { debug: () => {}, info: () => {}, warn: () => {} };
		const models = [base, fast];
		const circuits = createFallbackCircuitAccess({
			breaker: new FallbackCircuitBreaker(),
			owner: () => "session",
			now: () => 0,
			settings: () => ({ cooldownMs: 60_000, maxCooldownMs: 60_000 }),
			logger,
		});
		const controller = new RetryFallbackController({
			getSettings: () => ({ modelFallback: true, revertPolicy: "turn", chains: { [FAST]: [BASE] } }),
			registry: {
				find: (provider, id) => models.find((entry) => entry.provider === provider && entry.id === id),
				getAll: () => models,
				getUpstreamModelId: () => base.id,
				getServiceTier: (entry) => (entry.id === fast.id ? "priority" : undefined),
			},
			cooldowns: new SelectorCooldowns(() => 0),
			circuits,
			logger,
			switchModel: async () => {},
			emit: () => {},
			getCurrentSelector: () => ({ model: base }),
			isSessionFast: () => true,
			isAuthAvailable: () => true,
		});

		controller.noteHealthFailure(base, undefined, { errorMessage: "500 internal server error" });
		expect([circuits.isOpen(FAST), circuits.isOpen(BASE)]).toEqual([true, false]);
		expect(controller.knownOpenFailureOnCurrentModel()).toBe(true);

		controller.noteServed(BASE);
		expect(circuits.isOpen(FAST)).toBe(false);
		expect(controller.knownOpenFailureOnCurrentModel()).toBe(false);
	});
});
