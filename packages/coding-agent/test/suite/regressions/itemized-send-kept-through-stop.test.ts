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
