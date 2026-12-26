import {
	type Api,
	type AssistantMessage,
	fauxAssistantMessage,
	type FauxResponseFactory,
	type Model,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitProviderAccountsChanged } from "../../../src/core/extensions/builtin/anthropic-subscription/account-events.ts";
import { RetryFallbackController } from "../../../src/core/retry-fallback/controller.ts";
import { SelectorCooldowns } from "../../../src/core/retry-fallback/cooldown.ts";
import { ProbeBackScheduler } from "../../../src/core/retry-fallback/probe-scheduler.ts";
import type { SessionManager } from "../../../src/core/session-manager.ts";
import { registerFallbackModels } from "../fallback-provider-fixture.ts";
import { createHarness, type Harness } from "../harness.ts";

type RevertPolicy = "turn" | "cooldown-expiry" | "never";

const MINUTE = 60_000;
const STATED_RESET = "You have hit your ChatGPT usage limit. Try again in 120 min.";
const NO_RESET = "429 Too Many Requests: rate_limit_exceeded";
const limited = (errorMessage: string) => fauxAssistantMessage("", { stopReason: "error", errorMessage });
const limitedUntilStructured = (resetsAt: number, errorMessage = NO_RESET): AssistantMessage => ({
	...limited(errorMessage),
	providerDiagnostic: { category: "quota", evidence: "structured_status", resetsAt },
});
const ROUNDS_OVER_THE_ORIGINAL_WINDOW = 14;
const ROUNDS_OVER_THE_ORIGINAL_THRESHOLD = 8;
const ROUND_TEXT = Array.from({ length: 4_000 }, (_, index) => `word${index}`).join(" ");

describe("returning to a smaller original model after a fallback", () => {
	const harnesses: Harness[] = [];

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date", "performance"] });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length) harnesses.pop()?.cleanup();
		vi.useRealTimers();
	});

	async function grow(harness: Harness, rounds: number): Promise<void> {
		for (let round = 0; round < rounds; round++) {
			harness.sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: ROUND_TEXT }],
				timestamp: Date.now(),
			});
			harness.sessionManager.appendMessage({
				...fauxAssistantMessage(`noted ${round}`),
				api: harness.getModel().api,
				provider: "other-faux",
				model: "faux-2",
			});
		}
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
	}

	async function onFallback(
		policy: RevertPolicy,
		failure: string | (() => AssistantMessage),
		rounds = ROUNDS_OVER_THE_ORIGINAL_WINDOW,
		originalMaxTokens = 2_048,
		fallbackModel = { contextWindow: 1_000_000, maxTokens: 2_048 },
	): Promise<{
		harness: Harness;
		original: { limited: boolean };
		fallback: { limited: boolean; answer?: () => AssistantMessage };
		requests: () => string[];
	}> {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", contextWindow: 100_000, maxTokens: originalMaxTokens },
				{ id: "faux-2", ...fallbackModel },
				{ id: "faux-3", contextWindow: 1_000_000, maxTokens: 2_048 },
				{ id: "faux-4", contextWindow: 100_000, maxTokens: 2_048 },
			],
			persistSession: true,
			settings: {
				compaction: { enabled: true, reserveTokens: 5_000, speculativeEnabled: false },
				retry: {
					enabled: true,
					baseDelayMs: 1,
					maxRetries: 1,
					fallbackRevertPolicy: policy,
					fallbackChains: { "faux/faux-1": ["other-faux/faux-2"] },
				},
			},
		});
		harnesses.push(harness);
		registerFallbackModels(harness, "other-faux", ["faux-2", "faux-3", "faux-4"]);
		const original = { limited: true };
		const fallback: { limited: boolean; answer?: () => AssistantMessage } = { limited: false };
		const respond: FauxResponseFactory = (_context, _options, _state, model) => {
			if (model.id !== "faux-1") {
				if (fallback.answer) return fallback.answer();
				return fallback.limited ? limited(STATED_RESET) : fauxAssistantMessage("fallback answer");
			}
			return original.limited
				? typeof failure === "string"
					? limited(failure)
					: failure()
				: fauxAssistantMessage("original answer");
		};
		harness.setResponses(Array.from({ length: 60 }, () => respond));
		await harness.session.prompt("first");
		expect(harness.session.model?.id).toBe("faux-2");

		await grow(harness, rounds);

		let seen = harness.faux.getCallLog().length;
		return {
			harness,
			original,
			fallback,
			requests: () => {
				const calls = harness.faux.getCallLog().slice(seen);
				seen += calls.length;
				return calls.map((call) => {
					const request = JSON.stringify(call.context);
					return request.includes("</custom-instructions>") ? `${call.modelId} summary` : call.modelId;
				});
			},
		};
	}

	it.each(["turn", "cooldown-expiry", "never"] as const)(
		"keeps the whole conversation through three turns while the original is limited (%s)",
		async (policy) => {
			const { harness, requests } = await onFallback(policy, STATED_RESET);

			for (const turn of ["one", "two", "three"]) {
				await harness.session.prompt(turn);
				vi.advanceTimersByTime(10 * MINUTE);
			}

			expect(await compactions(harness.sessionManager)).toBe(0);
			expect(requests()).toEqual(["faux-2", "faux-2", "faux-2"]);
			expect(harness.eventsOfType("retry_fallback_reverted")).toHaveLength(0);
		},
	);

	it.each(["turn", "cooldown-expiry"] as const)(
		"returns once, on the first turn after the stated reset (%s)",
		async (policy) => {
			const { harness, original, requests } = await onFallback(policy, STATED_RESET);
			await harness.session.prompt("still limited");
			requests();

			original.limited = false;
			vi.advanceTimersByTime(121 * MINUTE);
			await harness.session.prompt("recovered");
			await harness.session.prompt("after the return");

			expect(requests()).toEqual(["faux-1", "faux-1"]);
			expect(harness.eventsOfType("retry_fallback_reverted")).toHaveLength(1);
			expect(await compactions(harness.sessionManager)).toBe(1);
		},
	);

	it("stays on the fallback after the stated reset when the policy is never", async () => {
		const { harness, original, requests } = await onFallback("never", STATED_RESET);

		original.limited = false;
		vi.advanceTimersByTime(121 * MINUTE);
		await harness.session.prompt("recovered");

		expect(requests()).toEqual(["faux-2"]);
		expect(await compactions(harness.sessionManager)).toBe(0);
	});

	it("returns in an open session once the reset that only the structured diagnostic states has passed", async () => {
		const resetsAt = Date.now() + 48 * 60 * MINUTE;
		const { harness, original, requests } = await onFallback("turn", () => limitedUntilStructured(resetsAt));

		vi.advanceTimersByTime(47 * 60 * MINUTE);
		await harness.session.prompt("an hour before the reset");
		original.limited = false;
		vi.advanceTimersByTime(2 * 60 * MINUTE);
		await harness.session.prompt("recovered");

		expect(requests()).toEqual(["faux-2", "faux-1"]);
	});

	describe("when the stated reset is already behind the clock that reads it", () => {
		const RESET = Date.UTC(2026, 10, 11, 15, 0);
		const CLOCK_TEXT = "You've hit your session limit · resets 3pm (UTC)";
		const forms: Array<[string, () => AssistantMessage]> = [
			["structured", () => limitedUntilStructured(RESET)],
			["structured, with a clock time in the text", () => limitedUntilStructured(RESET, CLOCK_TEXT)],
			[
				"a resets_at field",
				() => limited(`429 {"error":{"type":"usage_limit_reached","resets_at":${RESET / 1000}}}`),
			],
			["a clock time", () => limited(CLOCK_TEXT)],
		];

		it.each(
			forms.flatMap(([form, failure]) => [
				{ form, failure, late: "1 second", lateMs: 1_000 },
				{ form, failure, late: "a clock 2 minutes fast", lateMs: 2 * MINUTE },
				...(form.includes("clock time") ? [] : [{ form, failure, late: "days ago", lateMs: 3 * 24 * 60 * MINUTE }]),
			]),
		)("returns at the next turn ($form, $late)", async ({ failure, lateMs }) => {
			vi.setSystemTime(RESET + lateMs);
			const { harness, original, requests } = await onFallback("turn", failure);

			original.limited = false;
			await harness.session.prompt("next");

			expect(requests()).toEqual(["faux-1"]);
		});

		it.each([
			{ form: "a structured time 1 second ahead", aheadMs: 1_000, failure: () => limitedUntilStructured(RESET) },
			{
				form: "a duration of 4 minutes",
				aheadMs: 4 * MINUTE,
				failure: () => limited('429 {"error":{"type":"usage_limit_reached","reset_after_seconds":240}}'),
			},
		])("still waits for a reset ahead ($form)", async ({ aheadMs, failure }) => {
			vi.setSystemTime(RESET - aheadMs);
			const { harness, original, requests } = await onFallback("turn", failure);

			await harness.session.prompt("before the reset");
			original.limited = false;
			vi.advanceTimersByTime(aheadMs);
			await harness.session.prompt("at the reset");

			expect(requests()).toEqual(["faux-2", "faux-1"]);
		});
	});

	it("waits for the latest stated reset, over a later failure without one, and for nothing after an answer", async () => {
		const model = (id: string): Model<Api> => ({
			id,
			name: id,
			api: "faux",
			provider: id,
			baseUrl: "http://localhost:0",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 100_000,
			maxTokens: 2_048,
		});
		const models = [model("original"), model("fallback")];
		let current = models[0];
		let now = 0;
		let wouldCompact = false;
		const controller = new RetryFallbackController({
			getSettings: () => ({
				modelFallback: true,
				revertPolicy: "turn",
				chains: { "original/original": ["fallback/fallback"] },
			}),
			registry: { find: (provider) => models.find((entry) => entry.provider === provider), getAll: () => models },
			cooldowns: new SelectorCooldowns(() => now),
			logger: { debug: () => {}, info: () => {}, warn: () => {} },
			switchModel: async (next) => void (current = next),
			emit: () => {},
			getCurrentSelector: () => current && { model: current },
			isAuthAvailable: () => true,
			returnWouldCompact: () => wouldCompact,
		});
		const fail = async (limitResetAt: number | undefined, observed = true): Promise<void> => {
			wouldCompact = false;
			await controller.maybeRestorePrimary();
			controller.resetTurn();
			await controller.tryFallback("transient", { errorMessage: "failed", limitResetAt }, observed);
			wouldCompact = true;
		};
		const returnsAt = async (minute: number): Promise<boolean> => {
			now = minute * MINUTE;
			return await controller.maybeRestorePrimary();
		};

		await fail(120 * MINUTE);
		await fail(undefined, false);
		await fail(undefined);
		expect(await returnsAt(119)).toBe(false);
		expect(await returnsAt(120)).toBe(true);

		await fail(undefined);
		expect(await returnsAt(121)).toBe(true);

		await fail(10_000 * MINUTE);
		expect(await returnsAt(9_999)).toBe(false);
		controller.noteServed("original/original");
		expect(await returnsAt(9_999)).toBe(true);
	});

	it("returns on the next turn after its account changed in this process", async () => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET);

		original.limited = false;
		emitProviderAccountsChanged("faux", "login");
		await harness.session.prompt("signed in");

		expect(requests()).toEqual(["faux-1"]);
	});

	it.each(["turn", "cooldown-expiry"] as const)(
		"returns on the next turn after its account signed in from another process (%s)",
		async (policy) => {
			const resetsAt = Math.round(Date.now() / 1000) + 7_200;
			const { harness, original, requests } = await onFallback(
				policy,
				`429 {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_at":${resetsAt}}}`,
			);

			original.limited = false;
			harness.authStorage.set("faux", { type: "api_key", key: "synthetic-relogin-key" });
			await harness.session.prompt("signed in");

			expect(requests()).toEqual(["faux-1"]);
		},
	);

	it.each([
		"overloaded_error",
		"overloaded_error (retry-after-ms: 7200000)",
		"terminated: other side closed",
		NO_RESET,
	])("returns at the next turn after an outage, or a limit that stated no reset (%s)", async (outage) => {
		const { harness, original, requests } = await onFallback("turn", outage);
		original.limited = false;

		await harness.session.prompt("next");

		expect(requests()).toEqual(["faux-1"]);
	});

	it.each([
		{ limit: "states a reset ahead", failure: STATED_RESET, ahead: 120 * MINUTE },
		{ limit: "states no reset", failure: NO_RESET, ahead: undefined },
	])("tells its clients the reset that can hold the return ($limit)", async ({ failure, ahead }) => {
		const { harness } = await onFallback("turn", failure, 1);

		const [applied] = harness.eventsOfType("retry_fallback_applied");

		expect(applied.limitResetAt).toBe(ahead === undefined ? undefined : Date.now() + ahead);
	});

	it("returns once a probe of the original succeeded before its reset", async () => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET);
		const arm = vi.spyOn(ProbeBackScheduler.prototype, "arm").mockImplementation(() => {});
		const armProbe: unknown = Reflect.get(harness.session, "_armProbeBackForDemotedSelector");
		if (typeof armProbe !== "function") throw new Error("expected AgentSession._armProbeBackForDemotedSelector");
		armProbe.call(harness.session, "faux/faux-1", 120 * MINUTE);

		original.limited = false;
		arm.mock.calls[0]?.[0].onCleared("faux/faux-1");
		await harness.session.prompt("the probe answered");

		expect(requests()).toEqual(["faux-1"]);
	});

	it("stays while limited when the conversation fits the original but is over its compaction threshold", async () => {
		const { harness, requests } = await onFallback("turn", STATED_RESET, ROUNDS_OVER_THE_ORIGINAL_THRESHOLD);

		await harness.session.prompt("still limited");

		expect(requests()).toEqual(["faux-2"]);
		expect(await compactions(harness.sessionManager)).toBe(0);
	});

	it("stays while limited when only the original's output reserve leaves no room for the conversation", async () => {
		const { harness, requests } = await onFallback("turn", STATED_RESET, 5, 60_000);

		await harness.session.prompt("still limited");

		expect(requests()).toEqual(["faux-2"]);
		expect(await compactions(harness.sessionManager)).toBe(0);
	});

	it("answers a prompt too large for the limited original on the fallback", async () => {
		const { harness, requests } = await onFallback("turn", STATED_RESET, 1);

		await harness.session.prompt(Array.from({ length: ROUNDS_OVER_THE_ORIGINAL_WINDOW }, () => ROUND_TEXT).join(" "));

		expect(requests()).toEqual(["faux-2"]);
		expect(await compactions(harness.sessionManager)).toBe(0);
	});

	it("returns on the next turn when the conversation fits the original", async () => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET, 1);

		original.limited = false;
		await harness.session.prompt("next");

		expect(requests()).toEqual(["faux-1"]);
		expect(await compactions(harness.sessionManager)).toBe(0);
	});

	it.each(["turn", "cooldown-expiry", "never"] as const)(
		"leaves a fallback that is out of service at once (%s)",
		async (policy) => {
			const { harness, original, fallback, requests } = await onFallback(policy, STATED_RESET);
			fallback.limited = true;
			await harness.session.prompt("the fallback reaches its limit too");
			requests();

			original.limited = false;
			await harness.session.prompt("next");

			expect(requests()).toEqual(["faux-1"]);
		},
	);

	it("follows a model the user picks by hand", async () => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET);

		original.limited = false;
		await harness.session.setModel(harness.getModel());
		await harness.session.prompt("on my pick");

		expect(requests().at(-1)).toBe("faux-1");
	});

	it.each(["turn", "never"] as const)(
		"keeps a pick that waits for its compaction, also after the original's reset (%s)",
		async (policy) => {
			const { harness, original, requests } = await onFallback(policy, STATED_RESET);
			await harness.session.setModel(smallPick(harness));

			await harness.session.prompt("lands the pick");
			await harness.session.prompt("still limited");
			original.limited = false;
			vi.advanceTimersByTime(121 * MINUTE);
			await harness.session.prompt("the original recovered");

			expect(requests().slice(-3)).toEqual(["faux-4", "faux-4", "faux-4"]);
			expect(harness.eventsOfType("retry_fallback_reverted")).toEqual([]);
		},
	);

	it("starts a new episode when the original is picked by hand and is still limited", async () => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET);
		await harness.session.setModel(harness.getModel());

		await harness.session.prompt("lands the pick, which is still limited");
		expect(requests().slice(-2)).toEqual(["faux-1", "faux-2"]);
		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(2);
		expect(harness.eventsOfType("retry_fallback_reverted")).toEqual([]);

		original.limited = false;
		vi.advanceTimersByTime(121 * MINUTE);
		await harness.session.prompt("recovered");
		expect(requests()).toEqual(["faux-1"]);
	});

	it("keeps a model picked by hand while a starting turn reads the sign-in", async () => {
		const { harness, requests } = await onFallback("turn", STATED_RESET);
		const pick = harness.modelRegistry.find("other-faux", "faux-3");
		if (!pick) throw new Error("expected the picked model");
		harness.authStorage.set("faux", { type: "api_key", key: "synthetic-relogin-key" });
		const list = harness.authStorage.list.bind(harness.authStorage);
		vi.spyOn(harness.authStorage, "list").mockImplementationOnce(async () => {
			await harness.session.setModel(pick);
			return list();
		});

		await harness.session.prompt("on my pick");

		expect(requests()).toEqual(["faux-3"]);
		expect(await compactions(harness.sessionManager)).toBe(0);
	});

	it("survives two prompts at once and a stop, then returns after the reset", async () => {
		const { harness, original, fallback, requests } = await onFallback("turn", STATED_RESET);
		const { session } = harness;
		await Promise.allSettled([session.prompt("one"), session.prompt("two")]);
		await session.waitForIdle();
		fallback.answer = () => {
			fallback.answer = undefined;
			void session.stop();
			return fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "stopped" });
		};
		await session.prompt("stopped");
		await session.waitForIdle();
		expect(new Set(requests())).toEqual(new Set(["faux-2"]));
		expect(await compactions(session.sessionManager)).toBe(0);

		original.limited = false;
		vi.advanceTimersByTime(121 * MINUTE);
		await Promise.allSettled([session.prompt("three"), session.prompt("four")]);
		await session.waitForIdle();
		await session.prompt("five");
		expect(requests().at(-1)).toBe("faux-1");
	});
});

/** A model whose window needs a compaction first, so the session holds the switch until the next turn. */
function smallPick(harness: Harness): Model<Api> {
	const model = harness.modelRegistry.find("other-faux", "faux-4");
	if (!model) throw new Error("expected the picked model");
	return model;
}

async function compactions(manager: SessionManager): Promise<number> {
	return (await manager.getEntries()).filter((entry) => entry.type === "compaction").length;
}
