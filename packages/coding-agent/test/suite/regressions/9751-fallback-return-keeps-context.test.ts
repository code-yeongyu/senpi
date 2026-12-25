import { join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	fauxAssistantMessage,
	type FauxResponseFactory,
	type Model,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { emitProviderAccountsChanged } from "../../../src/core/extensions/builtin/anthropic-subscription/account-events.ts";
import type { InitialModelProvenance } from "../../../src/core/model-resolver.ts";
import { RetryFallbackController } from "../../../src/core/retry-fallback/controller.ts";
import { SelectorCooldowns } from "../../../src/core/retry-fallback/cooldown.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SessionManager, trailingFallbackWindow } from "../../../src/core/session-manager.ts";
import { getModelRuntime } from "../../model-runtime-test-utils.ts";
import { registerFallbackModels } from "../fallback-provider-fixture.ts";
import { createHarness, type Harness } from "../harness.ts";

type RevertPolicy = "turn" | "cooldown-expiry" | "never";

const MINUTE = 60_000;
const STATED_RESET = "You have hit your ChatGPT usage limit. Try again in 120 min.";
const NO_RESET = "429 Too Many Requests: rate_limit_exceeded";
const limited = (errorMessage: string) => fauxAssistantMessage("", { stopReason: "error", errorMessage });
const ROUNDS_OVER_THE_ORIGINAL_WINDOW = 14;
const ROUNDS_OVER_THE_ORIGINAL_THRESHOLD = 8;
const ROUND_TEXT = Array.from({ length: 4_000 }, (_, index) => `word${index}`).join(" ");

describe("returning to a smaller original model after a fallback", () => {
	const harnesses: Harness[] = [];
	const reopened: AgentSession[] = [];

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date", "performance"] });
	});

	afterEach(() => {
		for (const session of reopened.splice(0)) session.dispose();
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
		registerFallbackModels(harness, "other-faux", ["faux-2", "faux-3"]);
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

	async function reopen(
		harness: Harness,
		named?: { initialModelProvenance?: InitialModelProvenance },
	): Promise<AgentSession> {
		const file = harness.sessionManager.getSessionFile();
		if (!file) throw new Error("expected a persisted session");
		harness.session.dispose();
		const { session } = await createAgentSession({
			cwd: harness.tempDir,
			agentDir: join(harness.tempDir, "reopened-agent"),
			modelRuntime: getModelRuntime(harness.modelRegistry),
			settingsManager: harness.settingsManager,
			sessionManager: await SessionManager.open(file),
			autoTitleSessions: false,
			...(named ? { model: harness.getModel(), ...named } : {}),
		});
		reopened.push(session);
		return session;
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
		const { harness, original, requests } = await onFallback("turn", () => ({
			...limited(NO_RESET),
			providerDiagnostic: { category: "quota", evidence: "structured_status", resetsAt },
		}));

		vi.advanceTimersByTime(47 * 60 * MINUTE);
		await harness.session.prompt("an hour before the reset");
		original.limited = false;
		vi.advanceTimersByTime(2 * 60 * MINUTE);
		await harness.session.prompt("recovered");

		expect(requests()).toEqual(["faux-2", "faux-1"]);
	});

	it("reads a reset that only the structured diagnostic states, in an open and in a reopened session", async () => {
		const resetsAt = Date.now() + 48 * 60 * MINUTE;
		const { harness, original, requests } = await onFallback("turn", () => ({
			...limited(NO_RESET),
			providerDiagnostic: { category: "quota", evidence: "structured_status", resetsAt },
		}));

		vi.advanceTimersByTime(45 * MINUTE);
		await harness.session.prompt("long after the guessed cooldown");
		const session = await reopen(harness);
		await session.prompt("reopened");
		expect(requests()).toEqual(["faux-2", "faux-2"]);
		expect(await compactions(session.sessionManager)).toBe(0);

		original.limited = false;
		vi.advanceTimersByTime(48 * 60 * MINUTE);
		await session.prompt("recovered");
		expect(requests().at(-1)).toBe("faux-1");
	});

	it("keeps a stated reset over the account guard and a later failure without one, until it has passed", async () => {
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
		await controller.tryFallback("transient", { errorMessage: "usage limit reached", resetAt: 120 * MINUTE });
		await controller.maybeRestorePrimary();
		expect(current?.id).toBe("original");

		controller.resetTurn();
		await controller.tryFallback("transient", { errorMessage: "usage limit reached" }, false);
		await controller.maybeRestorePrimary();
		controller.resetTurn();
		now = 60 * MINUTE;
		await controller.tryFallback("transient", { errorMessage: "overloaded" });
		wouldCompact = true;
		now = 119 * MINUTE;
		expect(await controller.maybeRestorePrimary()).toBe(false);
		now = 120 * MINUTE;
		expect(await controller.maybeRestorePrimary()).toBe(true);

		controller.resetTurn();
		await controller.tryFallback("transient", { errorMessage: "overloaded" });
		now = 1_000 * MINUTE;
		expect(await controller.maybeRestorePrimary()).toBe(false);
	});

	it("returns on the next turn after its account changed in this process", async () => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET);

		original.limited = false;
		emitProviderAccountsChanged("faux", "login");
		await harness.session.prompt("signed in");

		expect(requests()).toEqual(["faux-1"]);
	});

	it("does not shorten the conversation for a limit that stated no reset, until its account signs in", async () => {
		const { harness, original, requests } = await onFallback("turn", NO_RESET);

		vi.advanceTimersByTime(60 * MINUTE);
		await harness.session.prompt("after the guessed cooldown");
		expect(requests()).toEqual(["faux-2"]);
		expect(await compactions(harness.sessionManager)).toBe(0);

		original.limited = false;
		harness.authStorage.set("faux", { type: "api_key", key: "synthetic-relogin-key" });
		await harness.session.prompt("signed in");
		expect(requests()).toEqual(["faux-1"]);
	});

	it("stays while limited when the conversation fits the original but is over its compaction threshold", async () => {
		const { harness, requests } = await onFallback("turn", STATED_RESET, ROUNDS_OVER_THE_ORIGINAL_THRESHOLD);

		await harness.session.prompt("still limited");
		const session = await reopen(harness);
		await session.prompt("still limited after reopening");

		expect(requests()).toEqual(["faux-2", "faux-2"]);
		expect(await compactions(session.sessionManager)).toBe(0);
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
			const { harness, original, fallback, requests } = await onFallback(policy, NO_RESET);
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

	it("survives a reopen, two prompts at once and a stop, then returns once after the reset", async () => {
		const { harness, original, fallback, requests } = await onFallback("turn", STATED_RESET);
		const session = await reopen(harness);
		const returns = () =>
			session.sessionManager
				.getBranchStructure()
				.filter((entry) => entry.type === "model_change" && entry.reason === "fallback-revert").length;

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
		expect(returns()).toBe(1);
		await session.prompt("five");
		expect(requests().at(-1)).toBe("faux-1");
	});

	it("returns after a reopen when its account signed in while the session was closed", async () => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET);

		original.limited = false;
		harness.authStorage.set("faux", { type: "api_key", key: "synthetic-relogin-key" });
		const session = await reopen(harness);
		await session.prompt("signed in while closed");

		expect(requests().at(-1)).toBe("faux-1");
		expect(requests()).not.toContain("faux-2");
	});

	it("a task child reopened with the model its parent named keeps its conversation while limited", async () => {
		const { harness, requests } = await onFallback("turn", STATED_RESET);

		const session = await reopen(harness, {});
		await session.prompt("next assignment");

		expect(requests()).toEqual(["faux-2"]);
		expect(await compactions(session.sessionManager)).toBe(0);
	});

	it("opens on the original when the command line named it", async () => {
		const { harness } = await onFallback("turn", STATED_RESET);

		const session = await reopen(harness, { initialModelProvenance: "cli" });

		expect(session.model?.id).toBe("faux-1");
	});

	it("opens on the original when the stated reset has passed", async () => {
		const { harness } = await onFallback("turn", STATED_RESET);
		vi.advanceTimersByTime(121 * MINUTE);

		const session = await reopen(harness);

		expect(session.model?.id).toBe("faux-1");
	});

	it("opens on the original when the fallback cannot hold the conversation either", async () => {
		const { harness } = await onFallback("turn", STATED_RESET, ROUNDS_OVER_THE_ORIGINAL_THRESHOLD, 2_048, {
			contextWindow: 100_000,
			maxTokens: 60_000,
		});

		const session = await reopen(harness);

		expect(session.model?.id).toBe("faux-1");
		expect(await compactions(session.sessionManager)).toBe(0);
		const entries = await session.sessionManager.getEntries();
		expect(entries.filter((entry) => entry.type === "model_change_rejected")).toEqual([]);
	});

	it("does not reopen on a fallback after the original has answered again", async () => {
		const { harness } = await onFallback("turn", STATED_RESET, 0);
		const { sessionManager } = harness;
		expect(trailingFallbackWindow(sessionManager.getBranchStructure())).toMatchObject({
			original: { provider: "faux", modelId: "faux-1" },
			current: { provider: "other-faux", modelId: "faux-2" },
		});

		const { api, provider, id } = harness.getModel();
		sessionManager.appendMessage({ ...fauxAssistantMessage("original answer"), api, provider, model: id });

		expect(trailingFallbackWindow(sessionManager.getBranchStructure())).toBeUndefined();
	});
});

async function compactions(manager: SessionManager): Promise<number> {
	return (await manager.getEntries()).filter((entry) => entry.type === "compaction").length;
}
