import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { SendMessageReceipt } from "../../../src/core/extensions/types.ts";
import { type ResumeFixture, resumeFixture, settle, settlesWithin } from "./issue-3811-resume-support.ts";

const RESULT = "Task A finished";
type Receipts = Promise<readonly SendMessageReceipt[] | undefined>;

function sendResult(fixture: ResumeFixture, triggerTurn: boolean): Receipts {
	return Promise.resolve(
		fixture
			.api()
			.sendMessage(
				{ customType: "omo-senpi:wake", content: RESULT, display: false },
				{ triggerTurn, deliverAs: "steer", items: [{ itemId: "a", producer: "task", content: RESULT }] },
			) as Receipts,
	);
}

/** Runs one turn and calls `onSettled` from its first `agent_settled` handler. */
async function runTurn(fixture: ResumeFixture, onSettled: () => void): Promise<void> {
	let armed = true;
	fixture.api().on("agent_settled", () => {
		if (!armed) return;
		armed = false;
		onSettled();
	});
	const toolStarted = fixture.toolStarted();
	const running = fixture.h.session.prompt("start");
	await toolStarted;
	fixture.releaseTool();
	await running;
}

function requestCount(fixture: ResumeFixture): number {
	return fixture.h.faux.state.callCount;
}

function copiesInLastRequest(fixture: ResumeFixture): number {
	return JSON.stringify(fixture.h.faux.getCallLog().at(-1)?.context.messages).split(RESULT).length - 1;
}

/** The person's next prompt meets one transient provider error; true when it is retried to an answer. */
async function nextTurnRetries(fixture: ResumeFixture): Promise<boolean> {
	fixture.h.settingsManager.applyOverrides({ retry: { enabled: true, baseDelayMs: 1, maxRetries: 1 } });
	fixture.h.setResponses([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
		fauxAssistantMessage("recovered"),
	]);
	const before = requestCount(fixture);
	await fixture.h.session.prompt("next");
	await settle(fixture);
	return requestCount(fixture) === before + 2;
}

async function copiesInNextRequest(fixture: ResumeFixture): Promise<number> {
	await fixture.h.session.prompt("next");
	await settle(fixture);
	return copiesInLastRequest(fixture);
}

describe("an itemized send that meets a person's stop", () => {
	const fixtures: ResumeFixture[] = [];
	afterEach(async () => {
		for (const fixture of fixtures.splice(0)) {
			await fixture.h.session.abort();
			fixture.h.cleanup();
		}
	});

	it.each([
		{ halt: "abort", order: "after", triggerTurn: true, disposition: "message_persisted" },
		{ halt: "abort", order: "before", triggerTurn: true, disposition: "message_persisted" },
		{ halt: "abort", order: "after", triggerTurn: false, disposition: "message_persisted" },
		{ halt: "stop", order: "after", triggerTurn: true, disposition: "notice_persisted" },
	] as const)(
		"answers and keeps a batch when $halt() comes $order the send in agent_settled (triggerTurn $triggerTurn)",
		async ({ halt, order, triggerTurn, disposition }) => {
			// Given a turn whose agent_settled handler sends a child's result while the person stops the session
			const fixture = await resumeFixture();
			fixtures.push(fixture);
			let receipts: Receipts | undefined;
			let halted: Promise<unknown> | undefined;
			await runTurn(fixture, () => {
				if (order === "before") halted = fixture.h.session[halt]();
				receipts = sendResult(fixture, triggerTurn);
				if (order === "after") halted = fixture.h.session[halt]();
			});
			await halted;

			// Then the sender is answered, and no turn started
			const answered = await settlesWithin(receipts as Receipts, "the batch's receipts");
			await settle(fixture);
			expect(answered?.map((receipt) => [receipt.itemId, receipt.disposition])).toEqual([["a", disposition]]);
			expect(requestCount(fixture)).toBe(2);

			// And the next turn sees the result once
			expect(await copiesInNextRequest(fixture)).toBe(1);
			expect(requestCount(fixture)).toBe(3);
		},
	);

	it("starts no turn for a batch an abort overtakes while its admission writes the session header", async () => {
		// Given a settled session and a batch whose header write is overtaken by an abort
		const fixture = await resumeFixture();
		fixtures.push(fixture);
		await runTurn(fixture, () => {});
		await settle(fixture);
		const manager = fixture.h.sessionManager;
		const persist = manager.persistHeaderNow.bind(manager);
		let aborted = false;
		manager.persistHeaderNow = async () => {
			if (!aborted) {
				aborted = true;
				await fixture.h.session.abort();
			}
			return persist();
		};

		// When the batch is sent
		const answered = await settlesWithin(sendResult(fixture, true), "the overtaken batch's receipts");
		await settle(fixture);

		// Then it is written once and answered, and only the person's next prompt starts a turn
		expect(aborted).toBe(true);
		expect(answered?.map((receipt) => receipt.disposition)).toEqual(["message_persisted"]);
		expect(requestCount(fixture)).toBe(2);
		expect(await copiesInNextRequest(fixture)).toBe(1);
	});

	it.each([
		{ decidedAgain: "after the aborted turn ended", secondWriteWaits: true },
		{ decidedAgain: "while the aborted turn still unwinds", secondWriteWaits: false },
	])(
		"starts no turn when an abort of a running turn overtakes the admission, delivered $decidedAgain",
		async ({ secondWriteWaits }) => {
			// Given a running turn and a batch whose header writes the test holds
			const fixture = await resumeFixture();
			fixtures.push(fixture);
			const toolStarted = fixture.toolStarted();
			const running = fixture.h.session.prompt("start");
			await toolStarted;
			const manager = fixture.h.sessionManager;
			const persist = manager.persistHeaderNow.bind(manager);
			const writes = [0, 1].map(() => ({
				reached: Promise.withResolvers<void>(),
				go: Promise.withResolvers<void>(),
			}));
			if (!secondWriteWaits) writes[1]?.go.resolve();
			let calls = 0;
			manager.persistHeaderNow = async () => {
				const write = writes[calls++];
				write?.reached.resolve();
				await write?.go.promise;
				return persist();
			};
			const sent = sendResult(fixture, true);
			await writes[0]?.reached.promise;

			// When the person aborts while the turn's tool still runs, and the batch is decided again
			const aborted = fixture.h.session.abort();
			writes[0]?.go.resolve();
			await settlesWithin(writes[1]?.reached.promise ?? Promise.resolve(), "the second admission", 2_000);
			fixture.releaseTool();
			await Promise.all([running, aborted]);
			writes[1]?.go.resolve();
			const answered = await settlesWithin(sent, "the batch's receipts", 2_000);
			await settle(fixture);

			// Then the sender is answered with no turn started, and the person's next turn sees the result once
			expect(answered?.map((receipt) => receipt.disposition)).toEqual(["message_persisted"]);
			expect(requestCount(fixture)).toBe(1);
			expect(await copiesInNextRequest(fixture)).toBe(1);
		},
	);

	it("starts no turn for a batch sent while the aborted turn still unwinds", async () => {
		// Given a turn a person has aborted whose tool has not returned yet
		const fixture = await resumeFixture();
		fixtures.push(fixture);
		const toolStarted = fixture.toolStarted();
		const running = fixture.h.session.prompt("start");
		await toolStarted;
		const aborted = fixture.h.session.abort();

		// When a child's result arrives and the turn then ends
		const sent = sendResult(fixture, true);
		fixture.releaseTool();
		await Promise.all([running, aborted]);
		const answered = await settlesWithin(sent, "the batch's receipts", 2_000);
		await settle(fixture);

		// Then the sender is answered with no turn started, and the person's next turn sees the result once
		expect(answered?.map((receipt) => receipt.disposition)).toEqual(["message_persisted"]);
		expect(requestCount(fixture)).toBe(1);
		expect(await copiesInNextRequest(fixture)).toBe(1);
	});

	it("holds a batch in custody while the aborted turn still unwinds", async () => {
		// Given a turn a person has aborted whose tool has not returned yet
		const fixture = await resumeFixture();
		fixtures.push(fixture);
		const toolStarted = fixture.toolStarted();
		const running = fixture.h.session.prompt("start");
		await toolStarted;
		const aborted = fixture.h.session.abort();

		// When a child's result arrives
		const sent = sendResult(fixture, true);
		const held = fixture.h.session.workObligations.active.map((record) => record.payload?.message.content);
		fixture.releaseTool();
		await Promise.all([running, aborted]);
		await settlesWithin(sent, "the batch's receipts", 2_000);

		// Then a restart could re-send it, and nothing is owed once it is answered
		expect(held).toEqual([RESULT]);
		expect(fixture.h.session.workObligations.activeCount).toBe(0);
	});

	it.each([{ sent: "while idle" }, { sent: "in a turn its header write outlasts" }])(
		"still retries the person's next turn after an idle abort overtakes a batch sent $sent",
		async ({ sent }) => {
			// Given a batch whose header write is still open once the session is idle
			const fixture = await resumeFixture();
			fixtures.push(fixture);
			const manager = fixture.h.sessionManager;
			const persist = manager.persistHeaderNow.bind(manager);
			const reached = Promise.withResolvers<void>();
			const go = Promise.withResolvers<void>();
			let batch: Receipts | undefined;
			const send = async () => {
				manager.persistHeaderNow = async () => {
					reached.resolve();
					await go.promise;
					return persist();
				};
				batch = sendResult(fixture, true);
				await reached.promise;
			};
			const toolStarted = fixture.toolStarted();
			const running = fixture.h.session.prompt("start");
			await toolStarted;
			if (sent !== "while idle") await send();
			fixture.releaseTool();
			await running;
			await settle(fixture);
			if (sent === "while idle") await send();

			// When the person aborts the idle session and then prompts into a transient provider error
			await fixture.h.session.abort();
			go.resolve();
			await settlesWithin(batch as Receipts, "the batch's receipts", 2_000);

			// Then that turn is not taken for the aborted one
			expect(await nextTurnRetries(fixture)).toBe(true);
		},
	);

	it("starts no turn when an abort comes after the turn ended but before its batch is delivered", async () => {
		// Given a batch sent while a turn runs, whose header write outlasts that turn
		const fixture = await resumeFixture();
		fixtures.push(fixture);
		const toolStarted = fixture.toolStarted();
		const running = fixture.h.session.prompt("start");
		await toolStarted;
		const manager = fixture.h.sessionManager;
		const persist = manager.persistHeaderNow.bind(manager);
		const reached = Promise.withResolvers<void>();
		const go = Promise.withResolvers<void>();
		manager.persistHeaderNow = async () => {
			reached.resolve();
			await go.promise;
			return persist();
		};
		const sent = sendResult(fixture, true);
		await reached.promise;
		fixture.releaseTool();
		await running;
		await settle(fixture);

		// When the person aborts the idle session before the write ends
		await fixture.h.session.abort();
		go.resolve();
		const answered = await settlesWithin(sent, "the batch's receipts", 2_000);
		await settle(fixture);

		// Then the sender is answered with no turn started, and the person's next turn sees the result once
		expect(answered?.map((receipt) => receipt.disposition)).toEqual(["message_persisted"]);
		expect(requestCount(fixture)).toBe(2);
		expect(await copiesInNextRequest(fixture)).toBe(1);
	});

	it("answers a batch deferred by a settle that fails", async () => {
		// Given a listener that sends a batch when the turn settles and then throws
		const fixture = await resumeFixture();
		fixtures.push(fixture);
		let sent: Receipts | undefined;
		fixture.h.session.subscribe((event) => {
			if (event.type !== "agent_settled" || sent !== undefined) return;
			sent = sendResult(fixture, true);
			throw new Error("listener failed");
		});

		// When the turn settles
		await runTurn(fixture, () => {}).catch(() => undefined);

		// Then the batch is still answered
		const answered = await settlesWithin(sent as Receipts, "the batch's receipts", 2_000);
		expect(answered?.map((receipt) => receipt.disposition)).toEqual(["message_persisted"]);
	});

	it("joins the turn a person already started when an abort overtakes the batch's admission", async () => {
		// Given a batch whose header write is overtaken by an abort and then by the person's next turn
		const fixture = await resumeFixture();
		fixtures.push(fixture);
		await runTurn(fixture, () => {});
		await settle(fixture);
		fixture.h.setResponses([
			fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const queued = Promise.withResolvers<void>();
		const agent = fixture.h.session.agent;
		const steer = agent.steer.bind(agent);
		agent.steer = (message) => {
			steer(message);
			queued.resolve();
		};
		const manager = fixture.h.sessionManager;
		const persist = manager.persistHeaderNow.bind(manager);
		let running: Promise<void> | undefined;
		let overtaken = false;
		manager.persistHeaderNow = async () => {
			if (!overtaken) {
				overtaken = true;
				await fixture.h.session.abort();
				const toolStarted = fixture.toolStarted();
				running = fixture.h.session.prompt("next");
				await toolStarted;
			}
			return persist();
		};

		// When the batch is sent and that turn goes on
		const sent = sendResult(fixture, true);
		await settlesWithin(queued.promise, "the batch joining the running turn", 2_000);
		fixture.releaseTool();
		const answered = await settlesWithin(sent, "the joined batch's receipts");
		await running;
		await settle(fixture);

		// Then the running turn's next request carries it once, and no other turn starts
		expect(answered?.map((receipt) => receipt.disposition)).toEqual(["message_persisted"]);
		expect(requestCount(fixture)).toBe(4);
		expect(copiesInLastRequest(fixture)).toBe(1);
	});

	it("still starts one turn for a batch sent from agent_settled when nobody stops the session", async () => {
		const fixture = await resumeFixture();
		fixtures.push(fixture);
		let receipts: Receipts | undefined;
		await runTurn(fixture, () => {
			receipts = sendResult(fixture, true);
		});
		const answered = await settlesWithin(receipts as Receipts, "the batch's receipts");
		await settle(fixture);
		expect(answered?.map((receipt) => receipt.disposition)).toEqual(["message_persisted"]);
		expect(requestCount(fixture)).toBe(3);
		expect(await copiesInNextRequest(fixture)).toBe(1);
	});
});
