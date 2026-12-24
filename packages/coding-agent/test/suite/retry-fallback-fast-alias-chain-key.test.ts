import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import serviceTierExtension from "../../src/core/extensions/builtin/service-tier.ts";
import { registerFallbackModels } from "./fallback-provider-fixture.ts";
import { createHarness, type Harness } from "./harness.ts";

const CODEX_PROVIDER = "chatgpt-subscription";
const BASE_ID = "gpt-6-luna";
const FAST_ID = `${BASE_ID}-fast`;
const OTHER_ID = "gpt-6.2-astra";
const FALLBACK_ID = "claude-haiku-5-5";
const BASE = `${CODEX_PROVIDER}/${BASE_ID}`;
const FAST = `${CODEX_PROVIDER}/${FAST_ID}`;
const OTHER = `${CODEX_PROVIDER}/${OTHER_ID}`;
const FALLBACK = `my-proxy/${FALLBACK_ID}`;
const USAGE_LIMIT =
	"You have hit your ChatGPT usage limit (pro plan). Buy credits at https://chatgpt.com/settings/usage.";

const TIER_REFUSED = "400 The requested service tier is not available for this model.";

/**
 * omo#12063: a session that starts on a `-fast` catalog alias runs on its base model (the
 * service-tier extension swaps it at session start and sends the priority tier instead), so a
 * chain keyed by the `-fast` selector it was started with must still govern the session.
 */
describe("a chain keyed by a -fast alias governs the base model the session runs on", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	async function startOnFastAlias(
		fallbackChains: Record<string, string[]>,
		modelServiceTiers?: Record<string, "auto">,
	): Promise<Harness> {
		const harness = await createHarness({
			api: "openai-codex-responses",
			provider: CODEX_PROVIDER,
			models: [{ id: FAST_ID }, { id: BASE_ID }, { id: OTHER_ID }, { id: FALLBACK_ID }],
			upstreamModelId: BASE_ID,
			serviceTier: "priority",
			fallbackNow: () => 0,
			extensionFactories: [serviceTierExtension],
			fileSettings: modelServiceTiers !== undefined,
			settings: {
				modelServiceTiers,
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, fallbackChains },
			},
		});
		harnesses.push(harness);
		registerFallbackModels(harness, "my-proxy", [FALLBACK_ID]);
		await harness.session.bindExtensions({});
		return harness;
	}

	for (const chainKey of [FAST, BASE]) {
		it(`#given a chain keyed ${chainKey} #when the ChatGPT usage limit fails the turn #then the next rung answers`, async () => {
			const harness = await startOnFastAlias({ [chainKey]: [FALLBACK] });
			expect(harness.session.model?.id).toBe(BASE_ID);
			harness.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: USAGE_LIMIT }),
				fauxAssistantMessage("fallback answer"),
			]);

			await harness.session.prompt("hello");

			expect({
				models: harness.faux.getCallLog().map((call) => call.modelId),
				applied: harness.eventsOfType("retry_fallback_applied").map((event) => [event.from, event.to]),
			}).toEqual({ models: [BASE_ID, FALLBACK_ID], applied: [[BASE, FALLBACK]] });
		});
	}

	// senpi#9580: the standard tier of the same model is a rung of its own after the -fast one.

	/** Answers in order and notes each request's model and the tier it carries on the wire. */
	function script(harness: Harness, answers: ReturnType<typeof fauxAssistantMessage>[]): unknown[][] {
		const requests: unknown[][] = [];
		harness.setResponses(
			answers.map((answer) => async (_context, _options, _state, model) => {
				const payload = await harness.getExtensionRunner().emitBeforeProviderRequest({ model: model.id });
				requests.push([model.provider, model.id, (payload as { service_tier?: string }).service_tier]);
				return answer;
			}),
		);
		return requests;
	}
	const refused = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: TIER_REFUSED });

	for (const { name, chains, remembered } of [
		{ name: "only the -fast alias has a chain", chains: { [FAST]: [BASE, FALLBACK] } },
		{
			name: "fast mode was turned off in an earlier session",
			chains: { [FAST]: [BASE, FALLBACK] },
			remembered: { [BASE]: "auto" as const },
		},
		{ name: "the base model has a chain of its own too", chains: { [FAST]: [BASE, FALLBACK], [BASE]: [FALLBACK] } },
	]) {
		it(`#given the base model as the next rung and ${name} #when the fast tier is refused #then the standard tier answers and the next turn is fast again`, async () => {
			const harness = await startOnFastAlias(chains, remembered);
			const requests = script(harness, [
				refused(),
				fauxAssistantMessage("standard answer"),
				fauxAssistantMessage("fast answer"),
			]);

			await harness.session.prompt("hello");
			expect(harness.session.isFastModeActive()).toBe(false);
			await harness.session.prompt("again");

			expect(requests.map(([, , tier]) => tier)).toEqual(["priority", undefined, "priority"]);
			expect(harness.session.isFastModeActive()).toBe(true);
			expect(harness.eventsOfType("retry_fallback_applied").map((event) => [event.from, event.to])).toEqual([
				[FAST, BASE],
			]);
		});
	}

	it("#given another Codex model between the two tiers #when it fails too #then the base model is still asked at the standard tier", async () => {
		const harness = await startOnFastAlias({ [FAST]: [OTHER, BASE] });
		const requests = script(harness, [refused(), refused(), fauxAssistantMessage("standard answer")]);

		await harness.session.prompt("hello");

		expect(requests).toEqual([
			[CODEX_PROVIDER, FAST_ID, "priority"],
			[CODEX_PROVIDER, OTHER_ID, undefined],
			[CODEX_PROVIDER, BASE_ID, undefined],
		]);
	});

	it("#given the base model as the next rung #when the standard tier fails too #then the rung after it answers", async () => {
		const harness = await startOnFastAlias({ [FAST]: [BASE, FALLBACK] });
		const requests = script(harness, [refused(), refused(), fauxAssistantMessage("fallback answer")]);

		await harness.session.prompt("hello");

		expect(requests).toEqual([
			[CODEX_PROVIDER, FAST_ID, "priority"],
			[CODEX_PROVIDER, BASE_ID, undefined],
			["my-proxy", FALLBACK_ID, undefined],
		]);
	});
});
