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

async function copiesInNextRequest(fixture: ResumeFixture): Promise<number> {
	await fixture.h.session.prompt("next");
	await settle(fixture);
	return JSON.stringify(fixture.h.faux.getCallLog().at(-1)?.context.messages).split(RESULT).length - 1;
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
	});
});
