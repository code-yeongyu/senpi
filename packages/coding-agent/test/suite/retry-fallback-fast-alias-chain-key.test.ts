import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { applyRetryFallbackProfile } from "../../src/core/agent-session-runtime.ts";
import serviceTierExtension from "../../src/core/extensions/builtin/service-tier.ts";
import { fallbackCircuitsFor } from "../../src/core/retry-fallback/circuit.ts";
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
	let now = 0;

	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
		now = 0;
	});

	async function startOnFastAlias(
		fallbackChains: Record<string, string[]>,
		modelServiceTiers?: Record<string, "auto">,
		basePin?: "priority",
	): Promise<Harness> {
		const harness = await createHarness({
			api: "openai-codex-responses",
			provider: CODEX_PROVIDER,
			models: [{ id: FAST_ID }, { id: BASE_ID }, { id: OTHER_ID }, { id: FALLBACK_ID }],
			upstreamModelId: BASE_ID,
			serviceTier: "priority",
			fallbackNow: () => now,
			extensionFactories: [serviceTierExtension],
			fileSettings: modelServiceTiers !== undefined,
			settings: {
				modelServiceTiers,
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, fallbackChains },
			},
		});
		harnesses.push(harness);
		registerFallbackModels(harness, "my-proxy", [FALLBACK_ID]);
		const base = harness.getModel(BASE_ID);
		if (base && basePin) harness.session.setScopedModels([{ model: base, serviceTier: basePin }]);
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

	it("#given the standard tier answering #when /fast off runs #then the session stays on the base model, also after a reload", async () => {
		const harness = await startOnFastAlias({ [FAST]: [BASE] }, {});
		const requests = script(harness, [refused(), fauxAssistantMessage("one"), fauxAssistantMessage("two")]);

		await harness.session.prompt("hello");
		await harness.session.prompt("/fast off");
		await harness.session.prompt("again");
		expect(requests.slice(1)).toEqual(Array(2).fill([CODEX_PROVIDER, BASE_ID, undefined]));

		await harness.session.reload();
		expect([harness.session.model?.id, harness.session.isFastModeActive()]).toEqual([BASE_ID, false]);
	});

	/** The real Codex path sends the request id, so an answer to `x-fast` names `x`. */
	function answerAsRequestId(harness: Harness): void {
		const { agent } = harness.session;
		const stream = agent.streamFunction;
		agent.streamFunction = (model, context, options) =>
			stream(model.id === FAST_ID ? { ...model, id: BASE_ID } : model, context, options);
	}

	it("#given answers that name the base model #when a model limit fails the fast tier #then the standard tier answers", async () => {
		const harness = await startOnFastAlias({ [FAST]: [BASE] });
		answerAsRequestId(harness);
		harness.setResponses([
			{
				...fauxAssistantMessage("", { stopReason: "error", errorMessage: USAGE_LIMIT }),
				errorCause: { type: "usage_limit", scope: "model" },
			},
			fauxAssistantMessage("standard answer"),
		]);

		await harness.session.prompt("hello");

		expect(harness.eventsOfType("retry_fallback_applied").map((event) => [event.from, event.to])).toEqual([
			[FAST, BASE],
		]);
	});

	it("#given answers that name the base model #when the fast tier streams again on a half-open probe #then its circuit closes", async () => {
		const harness = await startOnFastAlias({ [FAST]: [BASE] });
		answerAsRequestId(harness);
		const breaker = fallbackCircuitsFor(join(harness.tempDir, "agent"));
		const isOpen = () => breaker.isOpen(FAST, now, "sibling");
		const overloaded = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 503: overloaded" });
		harness.setResponses([
			...Array.from({ length: 4 }, overloaded),
			fauxAssistantMessage("standard answer"),
			fauxAssistantMessage("fast answer ".repeat(20)),
		]);

		await harness.session.prompt("hello");
		expect(isOpen()).toBe(true);
		now = 3_600_000;
		const openWhileStreaming: boolean[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "message_update") openWhileStreaming.push(isOpen());
		});
		await harness.session.prompt("again");

		expect(harness.session.model?.id).toBe(FAST_ID);
		expect(openWhileStreaming.at(-1)).toBe(false);
		expect(isOpen()).toBe(false);
	});

	it("#given the standard tier still answering #when the -fast model is picked meanwhile #then the answer closes the standard tier's circuit", async () => {
		const harness = await startOnFastAlias({ [FAST]: [BASE] });
		answerAsRequestId(harness);
		const breaker = fallbackCircuitsFor(join(harness.tempDir, "agent"));
		const fast = harness.getModel(FAST_ID);
		if (!fast) throw new Error(`Missing fixture model: ${FAST_ID}`);
		harness.setResponses([
			refused(),
			async () => {
				await harness.session.setSessionModel(fast);
				for (const selector of [FAST, BASE])
					breaker.open(selector, { now, cooldownMs: 60_000, maxCooldownMs: 60_000 });
				return fauxAssistantMessage("standard answer");
			},
		]);

		await harness.session.prompt("hello");

		expect([breaker.isOpen(FAST, now, "sibling"), breaker.isOpen(BASE, now, "sibling")]).toEqual([true, false]);
	});

	for (const { name, turnOn } of [
		{ name: "/fast on", turnOn: (harness: Harness) => harness.session.prompt("/fast on") },
		// What a reload keeps after /fast on, and what the RPC command sets.
		{ name: "the session flag alone", turnOn: async (harness: Harness) => harness.session.setSessionFastMode(true) },
		{
			name: "/fast on, then another model and back,",
			turnOn: async (harness: Harness) => {
				await harness.session.prompt("/fast on");
				for (const id of [OTHER_ID, FAST_ID]) {
					const model = harness.getModel(id);
					if (!model) throw new Error(`Missing fixture model: ${id}`);
					await harness.session.setSessionModel(model);
				}
			},
		},
	]) {
		it(`#given ${name} on the -fast model #when the fast tier is refused #then the base model runs at the standard tier`, async () => {
			const harness = await startOnFastAlias({ [FAST]: [BASE] }, {});
			await turnOn(harness);
			const tiers: unknown[] = [];
			harness.setResponses(
				[refused(), fauxAssistantMessage("standard answer")].map((answer) => () => {
					tiers.push(harness.session.effectiveServiceTier);
					return answer;
				}),
			);

			await harness.session.prompt("hello");

			expect(tiers).toEqual(["priority", undefined]);
		});
	}

	it("#given a late -fast chain #when the standard rung answers and reverts #then only effective tier changes are reported", async () => {
		const harness = await startOnFastAlias({});
		const reported = harness.eventsOfType("service_tier_changed").length;
		applyRetryFallbackProfile(harness.settingsManager, { modelFallback: true, fallbackChains: { [FAST]: [BASE] } });
		script(harness, [refused(), fauxAssistantMessage("standard answer"), fauxAssistantMessage("fast answer")]);

		await harness.session.prompt("hello");
		await harness.session.prompt("again");

		const events = harness.eventsOfType("service_tier_changed").slice(reported);
		expect(events.map((event) => [event.tier, event.fastMode])).toEqual([
			[undefined, false],
			["priority", true],
		]);
	});

	it("#given a chain that arrives after session_start #when the fast tier is refused in the first turn #then the standard tier answers", async () => {
		const harness = await startOnFastAlias({});
		expect(harness.session.model?.id).toBe(BASE_ID);
		applyRetryFallbackProfile(harness.settingsManager, { modelFallback: true, fallbackChains: { [FAST]: [BASE] } });
		const requests = script(harness, [
			refused(),
			fauxAssistantMessage("standard answer"),
			fauxAssistantMessage("fast answer"),
		]);

		await harness.session.prompt("hello");
		expect(harness.session.effectiveServiceTier).toBeUndefined();
		await harness.session.prompt("again");

		expect(requests.map(([, , tier]) => tier)).toEqual(["priority", undefined, "priority"]);
	});

	it("#given a chain that arrives after session_start #when the next turn is previewed #then the prefix is built and the session keeps its model", async () => {
		const harness = await startOnFastAlias({});
		applyRetryFallbackProfile(harness.settingsManager, { modelFallback: true, fallbackChains: { [FAST]: [BASE] } });

		const preview = await harness.getExtensionRunner().createContext().getPromptCachePrefixRequest?.();

		expect(preview).toMatchObject({ status: "ready" });
		expect(harness.session.model?.id).toBe(BASE_ID);
	});

	it("#given chains that change between turns #when the next turn is refused #then the chains of that moment decide", async () => {
		const harness = await startOnFastAlias({});
		const setChains = (fallbackChains: Record<string, string[]>) =>
			applyRetryFallbackProfile(harness.settingsManager, { modelFallback: true, fallbackChains });
		const turn = async (...answers: ReturnType<typeof fauxAssistantMessage>[]) => {
			const requests = script(harness, answers);
			await harness.session.prompt("hello");
			return requests.map(([, id, tier]) => [id, tier]);
		};

		expect(await turn(fauxAssistantMessage("fast answer"))).toEqual([[BASE_ID, "priority"]]);
		setChains({ [FAST]: [BASE] });
		expect(await turn(refused(), fauxAssistantMessage("standard answer"))).toEqual([
			[FAST_ID, "priority"],
			[BASE_ID, undefined],
		]);
		setChains({ [BASE]: [OTHER] });
		now += 3_600_000;
		expect(await turn(refused(), fauxAssistantMessage("other answer"))).toEqual([
			[BASE_ID, "priority"],
			[OTHER_ID, "priority"],
		]);
	});

	it("#given a remembered /fast off #when the fallback ends #then the return to priority is reported once", async () => {
		const harness = await startOnFastAlias({ [FAST]: [BASE] }, { [BASE]: "auto" });
		script(harness, [refused(), fauxAssistantMessage("standard answer"), fauxAssistantMessage("fast answer")]);
		await harness.session.prompt("hello");
		const reported = harness.eventsOfType("service_tier_changed").length;

		await harness.session.prompt("again");

		const events = harness.eventsOfType("service_tier_changed").slice(reported);
		expect(events.map((event) => [event.tier, event.fastMode])).toEqual([["priority", true]]);
	});

	it("#given a chain that is taken away after session_start #when the first turn runs #then the session is fast on the base model as without a chain", async () => {
		const harness = await startOnFastAlias({ [FAST]: [BASE] });
		applyRetryFallbackProfile(harness.settingsManager, { modelFallback: false, fallbackChains: {} });
		const requests = script(harness, [fauxAssistantMessage("fast answer")]);

		await harness.session.prompt("hello");

		expect(requests).toEqual([[CODEX_PROVIDER, BASE_ID, "priority"]]);
	});

	it.each(Array.from({ length: 25 }, (_, index) => index + 1))(
		"#given a random order of fast-mode toggles, model picks and refusals (seed %i) #when each request goes out #then it carries the tier computed from the user's choices",
		async (seed) => {
			type Model = "fast" | "base" | "other";
			const ids = { fast: FAST_ID, base: BASE_ID, other: OTHER_ID };
			let random = seed;
			const pick = <T>(items: readonly T[]): T => {
				random = (random * 48_271) % 2_147_483_647;
				return items[random % items.length] as T;
			};
			const harness = await startOnFastAlias({ [FAST]: [BASE, OTHER] }, {});
			// The oracle: the user's choices only, never what the session did with them.
			let picked: Model = "fast";
			let fastMode = true;
			let rememberedOff = false;
			// Until the first turn the session shows the base model with fast mode on, so picking that model changes nothing.
			let showsBase = true;
			const steps: string[] = [];
			const own = (model: Model) => (model === "fast" && !rememberedOff ? "priority" : undefined);
			const chosen = (model: Model) => (fastMode ? "priority" : own(model));

			for (let step = 0; step < 10; step++) {
				const action = pick(["on", "off", "fast", "base", "other", "prompt", "prompt", "prompt"] as const);
				if (action === "on" || action === "off") {
					steps.push(`/fast ${action}`);
					await harness.session.prompt(`/fast ${action}`);
					fastMode = action === "on";
					if (picked !== "other") {
						rememberedOff = !fastMode;
						picked = fastMode ? "fast" : "base";
					}
					if (fastMode) showsBase = false;
				} else if (action !== "prompt") {
					steps.push(`pick ${action}`);
					const model = harness.getModel(ids[action]);
					if (!model) throw new Error(`Missing fixture model: ${ids[action]}`);
					await harness.session.setSessionModel(model);
					if (action !== "base" || !showsBase) picked = action;
					if (action !== "base") showsBase = false;
				} else {
					showsBase = false;
					const rungs: Array<[Model, string | undefined]> =
						picked === "fast"
							? [
									["fast", chosen("fast")],
									["base", undefined],
									["other", undefined],
								]
							: picked === "base"
								? [
										["base", chosen("base")],
										["other", chosen("other")],
									]
								: [["other", chosen("other")]];
					const refusals = pick([0, 1, 2]) % rungs.length;
					steps.push(`prompt, ${refusals} refused`);
					now += 1_000_000_000;
					const computed: unknown[] = [];
					const sent = script(harness, [
						...Array.from({ length: refusals }, refused),
						fauxAssistantMessage("answer"),
					]);
					const stop = harness.session.subscribe((event) => {
						if (event.type === "message_start" && event.message.role === "assistant")
							computed.push(harness.session.effectiveServiceTier);
					});
					await harness.session.prompt("go");
					stop();
					const expected = rungs.slice(0, refusals + 1);
					const label = `seed ${seed}: ${steps.join(" -> ")}`;
					expect(
						sent.map(([, id, tier]) => [id, tier]),
						label,
					).toEqual(expected.map(([model, tier]) => [ids[model], tier]));
					expect(computed, label).toEqual(expected.map(([, tier]) => tier));
				}
			}
		},
	);

	it("#given the base model pinned to priority #when the fast tier is refused #then the same request is not sent again", async () => {
		const harness = await startOnFastAlias({ [FAST]: [BASE, FALLBACK] }, undefined, "priority");
		const requests = script(harness, [refused(), fauxAssistantMessage("fallback answer")]);

		await harness.session.prompt("hello");

		expect(requests.map(([provider, id]) => [provider, id])).toEqual([
			[CODEX_PROVIDER, BASE_ID],
			["my-proxy", FALLBACK_ID],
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
