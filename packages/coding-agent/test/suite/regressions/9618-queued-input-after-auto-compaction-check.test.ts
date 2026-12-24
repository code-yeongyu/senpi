import { fauxAssistantMessage, type ImageContent } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { deliveryIdOf } from "../../../src/core/delivery-ids.ts";
import { SESSION_CONTROL_DELIVERY_TYPE } from "../../../src/core/extensions/types.ts";
import { AgentSettlementInterruptedError } from "../../../src/core/agent-run-continuation.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

// senpi#9618: an auto-compaction at the end of a run reads the queue once. Input that joins the queue after that read, while the
// run still settles, must start its own turn. The input is submitted exactly there, so nothing depends on timing.
describe("input queued after an auto-compaction read the queue", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const IMAGE: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
	const FIRST_ANSWER = fauxAssistantMessage("a".repeat(24_000));
	const OVER_THRESHOLD = fauxAssistantMessage("b".repeat(18_000));
	const REPLY = fauxAssistantMessage("reply");
	const LONG_INPUT = "s".repeat(5_000);

	/** Calls `submit` each time a run-end check that ran a compaction has returned, before the run settles. */
	async function compactingHarness(submit: (harness: Harness, compaction: number) => Promise<void>, cancel = false) {
		const release = Promise.withResolvers<void>();
		const harness = await createHarness({
			persistSession: true,
			models: [{ id: "faux-1", contextWindow: 20_000, maxTokens: 64 }],
			settings: { compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text.startsWith("slow")) await release.promise;
						return { action: "continue" };
					});
					pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) =>
						cancel ? { cancel: true } : { compaction: { summary: "summary", firstKeptEntryId, tokensBefore } },
					);
				},
			],
		});
		harnesses.push(harness);
		const { session } = harness;
		const check: unknown = Reflect.get(session, "_checkCompaction");
		if (typeof check !== "function") throw new Error("Expected AgentSession._checkCompaction");
		let handled = 0;
		Reflect.set(session, "_checkCompaction", async (...args: unknown[]) => {
			const launched: unknown = await check.apply(session, args);
			const ended = compactions(harness);
			if (args[2] === undefined && ended > handled) {
				handled = ended;
				release.resolve();
				await submit(harness, ended);
			}
			return launched;
		});
		return harness;
	}

	const compactions = (harness: Harness) => harness.events.filter((event) => event.type === "compaction_end").length;

	/** Every user message a run took, also one that a later compaction summarized. */
	const sent = (harness: Harness) =>
		harness.events.flatMap((event) =>
			event.type === "message_end" && event.message.role === "user" ? [getMessageText(event.message)] : [],
		);

	async function settle({ session }: Harness) {
		await session.waitForSettledSessionWork();
		await session.waitForIdle();
	}

	/** Submits from a raw listener that holds the second run's end open until the settle waits for the core to go idle. */
	function submitWhileSettling({ agent }: Harness, submit: () => Promise<void>) {
		let ends = 0;
		agent.subscribe(async (event) => {
			if (event.type !== "agent_end" || ++ends !== 2) return;
			const settling = Promise.withResolvers<void>();
			const waitForIdle = agent.waitForIdle.bind(agent);
			agent.waitForIdle = () => {
				settling.resolve();
				return waitForIdle();
			};
			await settling.promise;
			agent.waitForIdle = waitForIdle;
			await submit();
		});
	}

	/** Runs a second turn that a provider error ends while its context is over the threshold. */
	async function failSecondTurn(harness: Harness) {
		const { session } = harness;
		const failed = fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_request_error: refused" });
		harness.setResponses([FIRST_ANSWER, failed, REPLY]);
		await session.prompt("first");
		session.setAutoCompactionEnabled(false);
		session.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "assistant") session.setAutoCompactionEnabled(true);
		});
		await session.prompt(LONG_INPUT);
		await settle(harness);
	}

	it.each(["steer", "followUp"] as const)("sends each %s once, in the order entered", async (streamingBehavior) => {
		const harness = await compactingHarness(async ({ session }) => {
			await session.prompt("one", { streamingBehavior });
			await session.prompt("two", { streamingBehavior, images: [IMAGE] });
		});
		harness.setResponses([FIRST_ANSWER, OVER_THRESHOLD, REPLY, REPLY]);

		await harness.session.prompt("first");
		await harness.session.prompt("second");
		await settle(harness);

		expect(sent(harness)).toEqual(["first", "second", "one", "two"]);
		expect(harness.session.pendingMessageCount).toBe(0);
		const withImage = harness.session.messages.find(
			(message) => message.role === "user" && JSON.stringify(message.content).includes('"two"'),
		);
		expect(withImage).toMatchObject({ content: expect.arrayContaining([IMAGE]) });
	});

	it("sends messages from another session in the order they arrived", async () => {
		const harness = await compactingHarness(async ({ session }) => {
			for (const [delivery_id, text] of [
				["d-1", "one"],
				["d-2", "two"],
			] as const)
				expect(session.externalAdmission.admit({ delivery_id, text, deliverAs: "followUp" }).kind).toBe("queued");
		});
		harness.setResponses([FIRST_ANSWER, OVER_THRESHOLD, REPLY, REPLY]);

		await harness.session.prompt("first");
		await harness.session.prompt("second");
		await settle(harness);

		const delivered = (await harness.sessionManager.getEntries()).flatMap((entry) =>
			entry.type === "custom_message" && entry.customType === SESSION_CONTROL_DELIVERY_TYPE
				? [deliveryIdOf({ role: "custom", ...entry, display: entry.display, timestamp: 0 })]
				: [],
		);
		expect(delivered).toEqual(["d-1", "d-2"]);
		expect(harness.session.externalAdmission.list()).toEqual({ pending: [], emitted: ["d-1", "d-2"] });
	});

	it("starts no further run when no input waits", async () => {
		const harness = await compactingHarness(async () => {});
		harness.setResponses([FIRST_ANSWER, OVER_THRESHOLD, REPLY]);

		await harness.session.prompt("first");
		await harness.session.prompt("second");
		await settle(harness);

		expect(compactions(harness)).toBe(1);
		expect(harness.events.filter((event) => event.type === "agent_start")).toHaveLength(2);
		expect(harness.events.filter((event) => event.type === "continuation_error")).toEqual([]);
		expect(harness.faux.getCallLog()).toHaveLength(2);
	});

	it("sends input whose hook outlived the compaction", async () => {
		const steers: Promise<unknown>[] = [];
		const harness = await compactingHarness(async () => {
			await Promise.all(steers);
		});
		harness.session.subscribe((event) => {
			if (event.type !== "compaction_start") return;
			for (const text of ["slow one", "slow two"]) steers.push(harness.session.steer(text));
		});
		harness.setResponses([FIRST_ANSWER, OVER_THRESHOLD, REPLY, REPLY]);

		await harness.session.prompt("first");
		await harness.session.prompt("second");
		await settle(harness);

		expect(sent(harness)).toEqual(["first", "second", "slow one", "slow two"]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("sends the input of each of two compactions in a row", async () => {
		const harness = await compactingHarness(async ({ session }, compaction) => {
			await session.prompt(`after ${compaction}`, { streamingBehavior: "steer" });
		});
		harness.setResponses([FIRST_ANSWER, OVER_THRESHOLD, REPLY, fauxAssistantMessage("c".repeat(24_000)), REPLY]);

		await harness.session.prompt("first");
		await harness.session.prompt("second");
		await settle(harness);
		await harness.session.prompt("third");
		await settle(harness);

		expect(compactions(harness)).toBe(2);
		expect(sent(harness)).toEqual(["first", "second", "after 1", "third", "after 2"]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("keeps the input queued when the required compaction was cancelled", async () => {
		const harness = await compactingHarness(async ({ session }) => {
			await session.prompt("one", { streamingBehavior: "steer" });
		}, true);
		harness.setResponses([FIRST_ANSWER, OVER_THRESHOLD, REPLY]);

		await harness.session.prompt("first");
		await expect(harness.session.prompt("second")).rejects.toThrow("compaction did not complete");
		await settle(harness);

		expect(sent(harness)).toEqual(["first", "second"]);
		expect(harness.session.pendingMessageCount).toBe(1);
	});

	it("sends input that arrives while the settle waits for the core to go idle", async () => {
		const harness = await compactingHarness(async () => {});
		const { session } = harness;
		submitWhileSettling(harness, () => session.prompt("late", { streamingBehavior: "steer" }));
		harness.setResponses([FIRST_ANSWER, OVER_THRESHOLD, REPLY, REPLY]);

		await session.prompt("first");
		await session.prompt("second");
		await settle(harness);

		expect(compactions(harness)).toBe(1);
		expect(sent(harness)).toEqual(["first", "second", "late"]);
		expect(session.pendingMessageCount).toBe(0);
	});

	it("keeps input queued that arrives while a failed turn settles, after its usage check", async () => {
		const harness = await compactingHarness(async () => {});
		const { session } = harness;
		submitWhileSettling(harness, () => session.prompt("late", { streamingBehavior: "steer" }));

		await failSecondTurn(harness);

		expect(compactions(harness)).toBe(1);
		expect(sent(harness)).toEqual(["first", LONG_INPUT]);
		expect(session.pendingMessageCount).toBe(1);
	});

	it("keeps the input queued when the user aborts during the usage check of a failed turn", async () => {
		const harness = await compactingHarness(async ({ session }) => {
			await session.prompt("late", { streamingBehavior: "steer" });
		});
		const { session } = harness;
		const usageHold: unknown = Reflect.get(session, "_queuedInputUsageHold");
		if (typeof usageHold !== "function") throw new Error("Expected AgentSession._queuedInputUsageHold");
		let checks = 0;
		Reflect.set(session, "_queuedInputUsageHold", async () => {
			checks += 1;
			await session.abort();
			return await usageHold.call(session);
		});

		await failSecondTurn(harness);

		expect({ checks, compactions: compactions(harness) }).toEqual({ checks: 1, compactions: 1 });
		expect(sent(harness)).toEqual(["first", LONG_INPUT]);
		expect(session.pendingMessageCount).toBe(1);
	});

	it("goes idle when the waiting input is taken back as its run starts", async () => {
		const harness = await compactingHarness(async () => {});
		const { agent, session } = harness;
		let takeBack = false;
		const port = agent.queuedInputPort;
		if (port === undefined) throw new Error("Expected a queued input port");
		const claim = port.claim.bind(port);
		port.claim = async (...args) => {
			if (takeBack) session.clearQueue();
			takeBack = false;
			return await claim(...args);
		};
		submitWhileSettling(harness, async () => {
			await session.prompt("late", { streamingBehavior: "steer" });
			takeBack = true;
		});
		harness.setResponses([FIRST_ANSWER, OVER_THRESHOLD, REPLY]);

		await session.prompt("first");
		await session.prompt("second");
		await settle(harness);

		expect(takeBack).toBe(false);
		expect(sent(harness)).toEqual(["first", "second"]);
		expect({ idle: session.isIdle, pending: session.pendingMessageCount }).toEqual({ idle: true, pending: 0 });
	});

	it("keeps the input queued when the settle gave up waiting for the core", async () => {
		const harness = await compactingHarness(async () => {});
		const { session } = harness;
		let giveUp = false;
		const continuations: { idleOrContinued(...args: unknown[]): Promise<boolean> } = Reflect.get(
			session,
			"_runContinuations",
		);
		const wait = continuations.idleOrContinued.bind(continuations);
		continuations.idleOrContinued = async (...args) => {
			const continued = await wait(...args);
			if (giveUp) throw new AgentSettlementInterruptedError("timeout");
			return continued;
		};
		submitWhileSettling(harness, async () => {
			await session.prompt("late", { streamingBehavior: "steer" });
			giveUp = true;
		});
		harness.setResponses([FIRST_ANSWER, OVER_THRESHOLD, REPLY]);

		await session.prompt("first");
		await session.prompt("second");
		await settle(harness);

		expect(giveUp).toBe(true);
		expect(sent(harness)).toEqual(["first", "second"]);
		expect(session.pendingMessageCount).toBe(1);
	});

	it("keeps the input queued when the host shuts down after the compaction", async () => {
		let shutdown: Promise<unknown> | undefined;
		const harness = await compactingHarness(async ({ session }) => {
			await session.steer("late");
			shutdown = session.abortForHostShutdown();
		});
		harness.setResponses([FIRST_ANSWER, OVER_THRESHOLD, REPLY]);

		await harness.session.prompt("first");
		await harness.session.prompt("second");
		await shutdown;
		await settle(harness);

		expect(sent(harness)).toEqual(["first", "second"]);
		expect(harness.session.pendingMessageCount).toBe(1);
	});

	it("settles a run whose waiting input could not be taken after that run's end", async () => {
		const harness = await compactingHarness(async () => {});
		const { agent, session } = harness;
		const port = agent.queuedInputPort;
		if (port === undefined) throw new Error("Expected a queued input port");
		const commit = port.commitConsumption.bind(port);
		let fail = false;
		port.commitConsumption = async (...args) => {
			if (fail) {
				fail = false;
				throw new Error("disk full");
			}
			await commit(...args);
		};
		let steered: Promise<unknown> | undefined;
		session.subscribe((event) => {
			if (event.type === "compaction_start") steered = session.steer("late");
			if (event.type === "compaction_end") fail = true;
		});
		harness.setResponses([FIRST_ANSWER, OVER_THRESHOLD, REPLY]);

		await session.prompt("first");
		await session.prompt("second").catch(() => undefined);
		await steered;
		await settle(harness);

		expect(fail).toBe(false);
		const types = harness.events.map((event) => event.type);
		const afterCompaction = types.slice(types.indexOf("compaction_end"));
		expect(afterCompaction.filter((type) => type === "agent_end" || type === "agent_settled")).toEqual([
			"agent_end",
			"agent_settled",
		]);
		expect(session.pendingMessageCount).toBe(1);
	});
});
