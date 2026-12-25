import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { emitProviderAccountsChanged } from "../../../src/core/extensions/builtin/anthropic-subscription/account-events.ts";
import type { InitialModelProvenance } from "../../../src/core/model-resolver.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SessionManager, trailingFallbackWindow } from "../../../src/core/session-manager.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { getModelRuntime } from "../../model-runtime-test-utils.ts";
import { registerFallbackModels } from "../fallback-provider-fixture.ts";
import { createHarness, type Harness } from "../harness.ts";

type RevertPolicy = "turn" | "cooldown-expiry" | "never";
type Original = { limited: boolean; answer?: (signal: AbortSignal | undefined) => Promise<AssistantMessage> };

const MINUTE = 60_000;
const STATED_RESET = "You have hit your ChatGPT usage limit. Try again in 120 min.";
const NO_RESET = "429 Too Many Requests: rate_limit_exceeded";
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

	async function onFallback(
		policy: RevertPolicy,
		errorMessage: string,
		rounds = ROUNDS_OVER_THE_ORIGINAL_WINDOW,
		originalMaxTokens = 2_048,
		fallbackModel = { contextWindow: 1_000_000, maxTokens: 2_048 },
	): Promise<{
		harness: Harness;
		original: Original;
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
		const original: Original = { limited: true };
		const fallback: { limited: boolean; answer?: () => AssistantMessage } = { limited: false };
		const respond: FauxResponseFactory = async (_context, options, _state, model) => {
			if (model.id !== "faux-1") {
				if (fallback.answer) return fallback.answer();
				return fallback.limited
					? fauxAssistantMessage("", { stopReason: "error", errorMessage: STATED_RESET })
					: fauxAssistantMessage("fallback answer");
			}
			if (original.answer) return original.answer(options?.signal);
			return original.limited
				? fauxAssistantMessage("", { stopReason: "error", errorMessage })
				: fauxAssistantMessage("original answer");
		};
		harness.setResponses(Array.from({ length: 60 }, () => respond));
		await harness.session.prompt("first");
		expect(harness.session.model?.id).toBe("faux-2");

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
					if (request.includes("Reply with OK.")) return `${call.modelId} check`;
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
		"returns once, on the first turn after the original recovers (%s)",
		async (policy) => {
			const { harness, original, requests } = await onFallback(policy, STATED_RESET);
			await harness.session.prompt("still limited");
			requests();

			original.limited = false;
			vi.advanceTimersByTime(121 * MINUTE);
			await harness.session.prompt("recovered");
			await harness.session.prompt("after the return");

			expect(requests()).toEqual(["faux-1 check", "faux-1", "faux-1"]);
			expect(harness.eventsOfType("retry_fallback_reverted")).toHaveLength(1);
			expect(await compactions(harness.sessionManager)).toBe(1);
			expect(harness.session.model?.id).toBe("faux-1");
		},
	);

	it("stays on the fallback after the original recovers when the policy is never", async () => {
		const { harness, original, requests } = await onFallback("never", STATED_RESET);

		original.limited = false;
		vi.advanceTimersByTime(121 * MINUTE);
		await harness.session.prompt("recovered");

		expect(requests()).toEqual(["faux-2"]);
		expect(await compactions(harness.sessionManager)).toBe(0);
	});

	it("asks a limit that stated no reset again only after its cooldown, without sending the conversation", async () => {
		const { harness, requests } = await onFallback("turn", NO_RESET);

		await harness.session.prompt("inside the cooldown");
		expect(requests()).toEqual(["faux-2"]);

		vi.advanceTimersByTime(60 * MINUTE);
		await harness.session.prompt("after the cooldown");
		expect(requests()).toEqual(["faux-1 check", "faux-2"]);

		await harness.session.prompt("the failed check started a new cooldown");
		expect(requests()).toEqual(["faux-2"]);
		expect(await compactions(harness.sessionManager)).toBe(0);
	});

	it("stays while limited when the conversation fits the original but is over its compaction threshold", async () => {
		const { harness, requests } = await onFallback("turn", STATED_RESET, ROUNDS_OVER_THE_ORIGINAL_THRESHOLD);

		await harness.session.prompt("still limited");
		expect(requests()).toEqual(["faux-2"]);

		const session = await reopen(harness);
		await session.prompt("still limited after reopening");
		expect(requests()).toEqual(["faux-1 check", "faux-2"]);
		expect(await compactions(session.sessionManager)).toBe(0);
	});

	it("stays while limited when only the original's output reserve leaves no room for the conversation", async () => {
		const { harness, requests } = await onFallback("turn", STATED_RESET, 5, 60_000);

		await harness.session.prompt("still limited");

		expect(requests()).toEqual(["faux-2"]);
		expect(await compactions(harness.sessionManager)).toBe(0);
	});

	it.each(["turn", "cooldown-expiry", "never"] as const)(
		"leaves a fallback that is out of service at once, whatever the original's cooldown (%s)",
		async (policy) => {
			const { harness, original, fallback, requests } = await onFallback(policy, NO_RESET);
			fallback.limited = true;
			await harness.session.prompt("the fallback reaches its limit too");
			requests();

			original.limited = false;
			await harness.session.prompt("next");

			expect(requests()).toEqual(["faux-1"]);
			expect(harness.session.model?.id).toBe("faux-1");
		},
	);

	it.each(["prompt signal", "session abort", "Escape"] as const)(
		"ends the check and the prompt on cancel (%s), and does not count it as a failure",
		async (kind) => {
			const { harness, original, requests } = await onFallback("turn", STATED_RESET);
			vi.advanceTimersByTime(121 * MINUTE);
			const promptSignal = new AbortController();
			const stops: Promise<void>[] = [];
			const cancel = {
				"prompt signal": () => promptSignal.abort(),
				"session abort": () => void stops.push(harness.session.abort()),
				Escape: () => pressEscape(harness.session),
			}[kind];
			let cancelledAtOnce: boolean | undefined;
			original.answer = async (signal) => {
				cancel();
				cancelledAtOnce = signal?.aborted;
				return fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "cancelled" });
			};

			await expect(harness.session.prompt("cancelled", { signal: promptSignal.signal })).rejects.toThrow(
				"Prompt cancelled before acceptance",
			);
			await Promise.all(stops);
			expect(cancelledAtOnce).toBe(true);
			expect(requests()).toEqual(["faux-1 check"]);

			original.answer = undefined;
			original.limited = false;
			await harness.session.prompt("next");
			expect(requests()).toEqual(["faux-1 check", "faux-1"]);
		},
	);

	it("runs one check for a starting turn and the input that joins it, and an abort ends that turn", async () => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET);
		vi.advanceTimersByTime(121 * MINUTE);
		original.answer = async (signal) => {
			await harness.session.prompt("joins", { streamingBehavior: "steer" });
			expect(harness.session.isCheckingOriginalModel).toBe(true);
			void harness.session.abort();
			expect(signal?.aborted).toBe(true);
			return fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "cancelled" });
		};

		await expect(harness.session.prompt("starts")).rejects.toThrow("Prompt cancelled before acceptance");
		await harness.session.waitForIdle();

		expect(requests()).toEqual(["faux-1 check"]);
		expect(harness.session.getQueuedInputs()).toHaveLength(1);
	});

	it.each(["a second prompt", "a wake"] as const)("%s waits until the check and the return are over", async (kind) => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET);
		const { session } = harness;
		vi.advanceTimersByTime(121 * MINUTE);
		let other: Promise<unknown> | undefined;
		let duringTheCheck: string[] | undefined;
		original.answer = async () => {
			original.answer = undefined;
			original.limited = false;
			other =
				kind === "a wake"
					? session.sendCustomMessage(
							{ customType: "monitor", content: "wake", display: false },
							{ triggerTurn: true },
						)
					: session.prompt("second");
			other.catch(() => {});
			for (let tick = 0; tick < 50; tick++) await new Promise((resolve) => setImmediate(resolve));
			duringTheCheck = requests();
			expect(session.isCheckingOriginalModel).toBe(true);
			return fauxAssistantMessage("OK");
		};

		await session.prompt("first");
		await Promise.allSettled([other]);
		await session.waitForIdle();

		expect(duringTheCheck).toEqual(["faux-1 check"]);
		expect(requests()).not.toContain("faux-2");
		expect(harness.eventsOfType("retry_fallback_reverted")).toHaveLength(1);
	});

	it("settles a failed run with queued input without checking the original", async () => {
		const { harness, original, fallback, requests } = await onFallback("turn", STATED_RESET);
		fallback.answer = () => {
			fallback.answer = undefined;
			void harness.session.steer("queued");
			return fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "provider rejected the request permanently",
			});
		};
		const settleQueuedInput: unknown = Reflect.get(harness.session, "_queuedInputUsageHold");
		if (typeof settleQueuedInput !== "function") throw new Error("expected AgentSession._queuedInputUsageHold");
		let settled = 0;
		Reflect.set(harness.session, "_queuedInputUsageHold", () => {
			settled++;
			original.limited = false;
			vi.advanceTimersByTime(121 * MINUTE);
			return settleQueuedInput.call(harness.session);
		});

		await harness.session.prompt("fails");
		await harness.session.waitForIdle();

		expect(settled).toBe(1);
		expect(requests()).toEqual(["faux-2", "faux-2"]);
	});

	it("does not check the original inside a run, only at the next turn", async () => {
		const { harness, original, fallback, requests } = await onFallback("cooldown-expiry", STATED_RESET);
		original.limited = false;
		fallback.answer = () => {
			fallback.answer = undefined;
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
		};
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start") vi.advanceTimersByTime(121 * MINUTE);
		});

		await harness.session.prompt("the reset passes while the fallback retries");
		expect(requests()).toEqual(["faux-2", "faux-2"]);
		expect(await compactions(harness.sessionManager)).toBe(0);

		await harness.session.prompt("next");
		expect(requests()).toEqual(["faux-1 check", "faux-1"]);
	});

	it("does not reopen on a fallback after the original has answered again", async () => {
		const { harness } = await onFallback("turn", STATED_RESET, 0);
		const { sessionManager } = harness;
		expect(trailingFallbackWindow(sessionManager.getBranchStructure())).toEqual({
			original: { provider: "faux", modelId: "faux-1" },
			current: { provider: "other-faux", modelId: "faux-2" },
		});

		const { api, provider, id } = harness.getModel();
		sessionManager.appendMessage({ ...fauxAssistantMessage("original answer"), api, provider, model: id });

		expect(trailingFallbackWindow(sessionManager.getBranchStructure())).toBeUndefined();
	});

	it("puts a cancelled prompt back into an empty editor only", () => {
		const cancelled = Object.assign(new Error("Prompt cancelled before acceptance"), { name: "AbortError" });
		const after = (draft: string, error: Error): string => {
			let text = draft;
			const editor = { getText: () => text, setText: (next: string) => void (text = next) };
			const report = Reflect.get(InteractiveMode, "reportPromptFailure");
			Reflect.apply(report, InteractiveMode, [{ editor, showError: () => {} }, error, "typed prompt"]);
			return text;
		};

		expect(after("", cancelled)).toBe("typed prompt");
		expect(after("new draft", cancelled)).toBe("new draft");
		expect(after("", new Error("another failure"))).toBe("");
	});

	it("keeps a model picked by hand while the check is waiting", async () => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET);
		vi.advanceTimersByTime(121 * MINUTE);
		const pick = harness.modelRegistry.find("other-faux", "faux-3");
		if (!pick) throw new Error("expected the picked model");
		original.answer = async () => {
			await harness.session.setModel(pick);
			return fauxAssistantMessage("OK");
		};

		await harness.session.prompt("on my pick");

		expect(requests()).toEqual(["faux-1 check", "faux-3"]);
		expect(harness.session.model?.id).toBe("faux-3");
		expect(await compactions(harness.sessionManager)).toBe(0);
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

	it("answers a prompt too large for the limited original on the fallback", async () => {
		const { harness, requests } = await onFallback("turn", STATED_RESET, 1);

		await harness.session.prompt(Array.from({ length: ROUNDS_OVER_THE_ORIGINAL_WINDOW }, () => ROUND_TEXT).join(" "));

		expect(requests()).toEqual(["faux-2"]);
		expect(await compactions(harness.sessionManager)).toBe(0);
	});

	it("returns on the next turn without a check when the conversation fits the original", async () => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET, 1);

		original.limited = false;
		await harness.session.prompt("next");

		expect(requests()).toEqual(["faux-1"]);
		expect(await compactions(harness.sessionManager)).toBe(0);
	});

	it("follows a model the user picks by hand without a check", async () => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET);

		original.limited = false;
		await harness.session.setModel(harness.getModel());
		await harness.session.prompt("on my pick");

		expect(requests()).not.toContain("faux-1 check");
		expect(harness.session.model?.id).toBe("faux-1");
	});

	it("checks the original again right after its account signs in", async () => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET);
		await harness.session.prompt("still limited");
		requests();

		original.limited = false;
		emitProviderAccountsChanged("faux", "login");
		await harness.session.prompt("signed in");

		expect(requests()).toEqual(["faux-1 check", "faux-1"]);
	});

	it.each(["turn", "cooldown-expiry"] as const)(
		"a session reopened on its fallback asks once and keeps its conversation until the stated reset (%s)",
		async (policy) => {
			const { harness, original, requests } = await onFallback(policy, STATED_RESET);
			const before = harness.session.agent.state.messages.length;

			const session = await reopen(harness);
			expect(session.model?.id).toBe("faux-2");
			expect(session.agent.state.messages).toHaveLength(before);
			await session.prompt("one");
			await session.prompt("two");
			expect(requests()).toEqual(["faux-1 check", "faux-2", "faux-2"]);
			expect(await compactions(session.sessionManager)).toBe(0);

			original.limited = false;
			vi.advanceTimersByTime(121 * MINUTE);
			await session.prompt("recovered");
			expect(requests()).toEqual(["faux-1 check", "faux-1 summary", "faux-1"]);
			expect(session.model?.id).toBe("faux-1");
		},
	);

	it("checks the original again after another process signs in to its account", async () => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET);
		await harness.session.prompt("still limited");
		requests();

		original.limited = false;
		harness.authStorage.set("faux", { type: "api_key", key: "synthetic-relogin-key" });
		await harness.session.prompt("signed in elsewhere");

		expect(requests()).toEqual(["faux-1 check", "faux-1"]);
	});

	it("returns on the first turn after reopening when a sign-in lifted the limit before its stated reset", async () => {
		const { harness, original, requests } = await onFallback("turn", STATED_RESET);

		original.limited = false;
		const session = await reopen(harness);
		await session.prompt("next");

		expect(requests()).toEqual(["faux-1 check", "faux-1 summary", "faux-1"]);
		expect(session.model?.id).toBe("faux-1");
	});

	it("a task child reopened with the model its parent named keeps its conversation while limited", async () => {
		const { harness, requests } = await onFallback("turn", STATED_RESET);

		const session = await reopen(harness, {});
		await session.prompt("next assignment");

		expect(requests()).toEqual(["faux-1 check", "faux-2"]);
		expect(await compactions(session.sessionManager)).toBe(0);
	});

	it("opens on the original when the command line named it", async () => {
		const { harness } = await onFallback("turn", STATED_RESET);

		const session = await reopen(harness, { initialModelProvenance: "cli" });

		expect(session.model?.id).toBe("faux-1");
	});
});

function pressEscape(session: AgentSession): void {
	const defaultEditor: { onEscape?: () => void; onAction: () => void } = { onAction: () => {} };
	const mode = {
		abortAndFireQueuedMessages: Reflect.get(InteractiveMode.prototype, "abortAndFireQueuedMessages"),
		session,
		defaultEditor,
		ui: {},
		clearAllQueues: () => ({ steering: [], followUp: [] }),
		updatePendingMessagesDisplay: () => {},
		subscribeImageMarkers: () => {},
		hideShortcutOverlay: () => {},
	};
	Reflect.apply(Reflect.get(InteractiveMode.prototype, "setupKeyHandlers"), mode, []);
	defaultEditor.onEscape?.();
}

async function compactions(manager: SessionManager): Promise<number> {
	return (await manager.getEntries()).filter((entry) => entry.type === "compaction").length;
}
