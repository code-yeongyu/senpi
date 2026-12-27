import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/index.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

// senpi#9629: a continuation (after a compaction, or a retry) is scheduled first and starts its run later. An abort in between finds
// no run in the core, so it must stop the continuation itself. The abort is made exactly there, so nothing depends on timing.
describe("abort of a continuation whose run has not started", () => {
	const harnesses: Harness[] = [];
	/** `aborted` of each `agent_end` as extensions get it: only that event carries who aborted the run. */
	const aborted: boolean[] = [];
	afterEach(() => {
		aborted.length = 0;
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});
	const recordAborted = (pi: ExtensionAPI) =>
		void pi.on("agent_end", (event) => void aborted.push(event.aborted === true));

	const REPLY = fauxAssistantMessage("reply");
	const MOMENTS = {
		scheduled: "_scheduleContinuationAfterCurrentEvent",
		admission: "_revalidateScheduledContinuationAdmission",
	} as const;
	const STOPS = {
		abort: ({ session }: Harness) => session.abort(),
		stop: ({ session }: Harness) => session.stop(),
		"clear and stop": ({ session }: Harness) => {
			session.clearQueue({ abortWillFollow: true });
			return session.stop();
		},
	} as const;
	type Moment = keyof typeof MOMENTS;

	/** Calls `act` once, at `moment` of the first scheduled continuation. */
	function actAt(harness: Harness, moment: Moment, act: (harness: Harness) => Promise<unknown>) {
		const { session } = harness;
		const original: unknown = Reflect.get(session, MOMENTS[moment]);
		if (typeof original !== "function") throw new Error(`Expected AgentSession.${MOMENTS[moment]}`);
		const acted: { done?: Promise<unknown>; streaming?: boolean } = {};
		Reflect.set(session, MOMENTS[moment], (...args: unknown[]) => {
			const result: unknown = original.apply(session, args);
			if (acted.done === undefined) {
				acted.streaming = session.isStreaming;
				acted.done = act(harness);
			}
			return result;
		});
		return acted;
	}

	/** `auto` compacts at the end of a run that is still open; `manual` compacts an idle session. */
	async function compactWithQueuedInput(
		kind: "auto" | "manual",
		moment: Moment,
		act: (harness: Harness) => Promise<unknown>,
	) {
		let queued = false;
		const harness = await createHarness({
			persistSession: true,
			models: [{ id: "faux-1", contextWindow: 20_000, maxTokens: 64 }],
			settings: { compaction: { enabled: kind === "auto", reserveTokens: 10_000, keepRecentTokens: 1 } },
			extensionFactories: [
				recordAborted,
				(pi) => {
					pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => {
						if (!queued) await harness.session.steer("queued");
						queued = true;
						return { compaction: { summary: "summary", firstKeptEntryId, tokensBefore } };
					});
				},
			],
		});
		harnesses.push(harness);
		const acted = actAt(harness, moment, act);
		harness.setResponses([
			fauxAssistantMessage("a".repeat(24_000)),
			fauxAssistantMessage("b".repeat(18_000)),
			REPLY,
			REPLY,
			REPLY,
		]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		if (kind === "manual") await harness.session.compact();
		await settle(harness);
		expect(acted.streaming).toBe(kind === "auto");
		await acted.done;
		return harness;
	}

	async function settle({ session }: Harness) {
		await session.waitForSettledSessionWork();
		await session.waitForIdle();
	}

	const sent = (harness: Harness) =>
		harness
			.eventsOfType("message_end")
			.flatMap(({ message }) => (message.role === "user" ? [getMessageText(message)] : []));

	const cases = (["auto", "manual"] as const).flatMap((kind) =>
		(["scheduled", "admission"] as const).flatMap((moment) =>
			(["abort", "stop", "clear and stop"] as const).map((how) => [kind, moment, how] as const),
		),
	);

	it.each(cases)("%s compaction, %s, %s: sends no request", async (kind, moment, how) => {
		const harness = await compactWithQueuedInput(kind, moment, STOPS[how]);

		expect(harness.faux.getCallLog()).toHaveLength(2);
		expect(sent(harness)).toEqual(["first", "second"]);
		expect(harness.session.pendingMessageCount).toBe(how === "clear and stop" ? 0 : 1);
		expect(harness.eventsOfType("continuation_error")).toEqual([]);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(2);
		expect(harness.session.isIdle).toBe(true);
		expect(harness.session.hasScheduledContinuation).toBe(false);
	});

	it.each(["auto", "manual"] as const)("%s compaction: the abort is reported once and ends with it", async (kind) => {
		const harness = await compactWithQueuedInput(kind, "admission", STOPS.abort);
		expect(harness.eventsOfType("session_abort")).toHaveLength(1);
		aborted.length = 0;

		await harness.session.prompt("third");
		await settle(harness);

		expect(sent(harness).toSorted()).toEqual(["first", "queued", "second", "third"]);
		expect(harness.eventsOfType("agent_end").at(-1)?.messages.at(-1)).toMatchObject({ stopReason: "stop" });
		expect(aborted).not.toContain(true);
		expect(aborted.length).toBeGreaterThan(0);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it.each(["auto", "manual"] as const)("%s compaction: keepQueued still sends the input once", async (kind) => {
		const harness = await compactWithQueuedInput(kind, "admission", ({ session }) =>
			session.abort({ keepQueued: true }),
		);
		await settle(harness);

		expect(sent(harness)).toEqual(["first", "second", "queued"]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("keeps the input queued when the host shuts down", async () => {
		const harness = await compactWithQueuedInput("auto", "admission", ({ session }) =>
			session.abortForHostShutdown(),
		);

		expect(sent(harness)).toEqual(["first", "second"]);
		expect(harness.session.pendingMessageCount).toBe(1);
	});

	it.each(["scheduled", "admission"] as const)("stops a retry, %s, and closes it", async (moment) => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
			extensionFactories: [recordAborted],
		});
		harnesses.push(harness);
		const acted = actAt(harness, moment, STOPS.stop);
		const overloaded = fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
		harness.setResponses([overloaded, overloaded, REPLY]);

		await harness.session.prompt("first");
		await settle(harness);
		await acted.done;

		expect(harness.faux.getCallLog()).toHaveLength(1);
		expect(harness.eventsOfType("auto_retry_end")).toMatchObject([{ success: false, finalError: "Retry cancelled" }]);
		expect({ idle: harness.session.isIdle, attempt: harness.session.retryAttempt }).toEqual({
			idle: true,
			attempt: 0,
		});

		// The stop ended with that run: the next one retries, and no extension hears it as aborted.
		aborted.length = 0;
		await harness.session.prompt("second");
		await settle(harness);
		expect(sent(harness)).toEqual(["first", "second"]);
		expect(harness.faux.getCallLog()).toHaveLength(3);
		expect(harness.eventsOfType("auto_retry_end").at(-1)).toMatchObject({ success: true });
		expect(aborted).toEqual([false, false]);
	});

	it("a stopped retry leaves its compaction skip to no later run", async () => {
		// A retry over the threshold lets its own answer skip that check. Where an external owner compacts, nothing else exempts
		// the next answer, so a skip left behind would decide how the next run treats input that arrives as it ends.
		const harness = await createHarness({
			persistSession: true,
			models: [{ id: "faux-1", contextWindow: 20_000, maxTokens: 64 }],
			settings: {
				compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 1 },
				retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
			},
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", () => ({ cancel: true, rejectionCause: "external-owner" as const }));
				},
			],
		});
		harnesses.push(harness);
		const { session, sessionManager } = harness;
		const skip = () => Reflect.get(session, "_skipNextPostRetryCompactionCheck");
		session.subscribe((event) => {
			if (event.type !== "auto_retry_start") return;
			sessionManager.appendMessage({ role: "user", content: "x".repeat(12_000), timestamp: Date.now() });
		});
		let whenStopped: unknown;
		const acted = actAt(harness, "scheduled", () => {
			whenStopped = skip();
			return session.stop();
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			REPLY,
		]);

		await session.prompt("first");
		await settle(harness);
		await acted.done;

		expect(whenStopped).toBe(true);
		expect(skip()).toBe(false);
	});

	it.each(["session_before_compact", "session_compact"] as const)(
		"stops while the admission runs its own compaction, in %s",
		async (moment) => {
			let compactions = 0;
			let stopped: Promise<void> | undefined;
			const stopInSecond = () => {
				if (compactions === 2) stopped = harness.session.stop();
			};
			const harness = await createHarness({
				persistSession: true,
				models: [{ id: "faux-1", contextWindow: 20_000, maxTokens: 64 }],
				settings: { compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => {
							compactions += 1;
							if (compactions === 1) await harness.session.steer("queued");
							if (moment === "session_before_compact") stopInSecond();
							return { compaction: { summary: "summary", firstKeptEntryId, tokensBefore } };
						});
						pi.on("session_compact", () => {
							if (moment === "session_compact") stopInSecond();
						});
					},
				],
			});
			harnesses.push(harness);
			// Content that arrives after the schedule puts the context over the limit, so the admission must compact first.
			actAt(harness, "scheduled", async ({ sessionManager }) =>
				sessionManager.appendMessage({ role: "user", content: "x".repeat(48_000), timestamp: Date.now() }),
			);
			harness.setResponses([REPLY, REPLY, REPLY, REPLY]);
			await harness.session.prompt("first");
			await harness.session.prompt("second");
			await harness.session.compact();
			await settle(harness);
			expect(compactions).toBe(2);
			await stopped;

			expect(harness.faux.getCallLog()).toHaveLength(2);
			expect(harness.eventsOfType("continuation_error")).toEqual([]);
			expect({ idle: harness.session.isIdle, pending: harness.session.pendingMessageCount }).toEqual({
				idle: true,
				pending: 1,
			});
		},
	);
});
