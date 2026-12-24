import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

// senpi#9629: a continuation (after a compaction, or a retry) is scheduled first and starts its run later. An abort in between finds
// no run in the core, so it must stop the continuation itself. The abort is made exactly there, so nothing depends on timing.
describe("abort of a continuation whose run has not started", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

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

		await harness.session.prompt("third");
		await settle(harness);

		expect(sent(harness).toSorted()).toEqual(["first", "queued", "second", "third"]);
		expect(harness.eventsOfType("agent_end").at(-1)?.messages.at(-1)).toMatchObject({ stopReason: "stop" });
		expect(harness.eventsOfType("agent_end").filter((event) => event.aborted)).toEqual([]);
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
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } } });
		harnesses.push(harness);
		const acted = actAt(harness, moment, STOPS.stop);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			REPLY,
			REPLY,
		]);

		await harness.session.prompt("first");
		await settle(harness);
		await acted.done;

		expect(harness.faux.getCallLog()).toHaveLength(1);
		expect(harness.eventsOfType("auto_retry_end")).toMatchObject([{ success: false, finalError: "Retry cancelled" }]);
		expect({ idle: harness.session.isIdle, attempt: harness.session.retryAttempt }).toEqual({
			idle: true,
			attempt: 0,
		});

		await harness.session.prompt("second");
		await settle(harness);
		expect(sent(harness)).toEqual(["first", "second"]);
		expect(harness.eventsOfType("agent_end").at(-1)?.aborted).toBeUndefined();
	});
});
