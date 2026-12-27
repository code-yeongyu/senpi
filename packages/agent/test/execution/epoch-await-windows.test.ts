// senpi#5729 (S35 review fold): every await between a hand's epoch check and the moment a call dispatches (or an ack
// lands) is a window in which the new owner's floor can rise. Each row opens one such window, raises the floor inside
// it, and requires the old owner's frame to be fenced: the tool never runs and nothing is recorded as acknowledged.
import { describe, expect, it } from "vitest";
import { fenceMidWalk, type Hand, invoke, openHand, settleMicrotasks } from "./epoch-window-hand.ts";

interface Window {
	readonly name: string;
	readonly ledger: boolean;
	readonly sequential?: boolean;
	/** Opens the window around the old owner's frame, raises the floor inside it, and closes it. */
	readonly run: (hand: Hand) => Promise<void>;
	readonly outcome: { readonly id: string; readonly reply: string };
	readonly ran: readonly string[];
	readonly states: readonly (readonly string[])[];
}

const WINDOWS: readonly Window[] = [
	{
		name: "no ledger: the floor rises while the call opens its scope",
		ledger: false,
		run: async (hand) => {
			const pending = hand.link.deliver(invoke("e1"));
			await hand.raise();
			hand.opening.resolve();
			await pending;
			await hand.untilReply("e1");
		},
		outcome: { id: "e1", reply: "refused:epoch_fenced" },
		ran: [],
		states: [],
	},
	{
		name: "no ledger: the floor rises while the call waits behind an earlier sequential call",
		ledger: false,
		sequential: true,
		run: async (hand) => {
			const releaseFirst = hand.bodyGate("e0");
			hand.opening.resolve();
			await hand.link.deliver(invoke("e0"));
			await hand.link.deliver(invoke("e1"));
			await hand.raise();
			releaseFirst();
			await hand.untilReply("e1");
		},
		outcome: { id: "e1", reply: "refused:epoch_fenced" },
		ran: ["e0"],
		states: [],
	},
	{
		name: "ledger: the floor rises while the call opens its scope",
		ledger: true,
		run: async (hand) => {
			const pending = hand.link.deliver(invoke("e1"));
			await hand.raise();
			hand.opening.resolve();
			await pending;
		},
		outcome: { id: "e1", reply: "refused:epoch_fenced" },
		ran: [],
		states: [],
	},
	{
		name: "ledger: the floor rises between two steps of the call's walk",
		ledger: true,
		run: (hand) => fenceMidWalk(hand),
		outcome: { id: "e1", reply: "refused:epoch_fenced" },
		ran: [],
		// senpi#8431: the record stays at a resumable step, never dispatched, for the current owner's re-issue.
		states: [["e1", "prepared"]],
	},
	{
		name: "ledger: the old owner's invoke passes its check while the floor's raise is queued ahead of it",
		ledger: true,
		run: async (hand) => {
			hand.opening.resolve();
			const release = hand.holdAdmission();
			const raised = hand.raise();
			await settleMicrotasks();
			const pending = hand.link.deliver(invoke("e1"));
			release();
			await Promise.all([pending, raised]);
		},
		outcome: { id: "e1", reply: "refused:epoch_fenced" },
		ran: [],
		states: [],
	},
	{
		name: "ledger: the old owner's ack passes its check while the floor's raise is queued ahead of it",
		ledger: true,
		run: async (hand) => {
			hand.opening.resolve();
			await hand.link.deliver(invoke("e1"));
			await hand.untilReply("e1");
			const release = hand.holdAdmission();
			const raised = hand.raise();
			await settleMicrotasks();
			const acked = hand.link.deliver({ kind: "ack", executionId: "e1", epoch: 1 }, "s");
			release();
			await Promise.all([acked, raised]);
		},
		outcome: { id: "e1", reply: "settled" },
		ran: ["e1"],
		states: [["e1", "result"]],
	},
];

describe("a floor raised in any await between a hand's epoch check and dispatch fences the old owner (S35)", () => {
	it.each(WINDOWS)("$name", async (window) => {
		const hand = await openHand({ ledger: window.ledger, ...(window.sequential ? { sequential: true } : {}) });
		await window.run(hand);
		expect({
			reply: hand.outcome(window.outcome.id),
			ran: hand.ran,
			states: await hand.states(),
		}).toEqual({ reply: window.outcome.reply, ran: window.ran, states: window.states });
	});
});

// senpi#8431: the execution id is durable across owners (#6032), so the record a fenced walk leaves also belongs to
// the current owner's same-id re-issue (#6034): that re-issue runs exactly once, live and after a hand restart, and the
// old owner's frame still never dispatches.
describe("after a mid-walk fence, the current owner's same-id re-issue at the new epoch runs once", () => {
	it.each([
		{ on: "the live hand", restart: false },
		{ on: "a restarted hand", restart: true },
	])("on $on", async ({ restart }) => {
		const fencedHand = await openHand({ ledger: true });
		await fenceMidWalk(fencedHand);
		const hand = restart
			? await openHand({ ledger: true, restartOn: { medium: fencedHand.medium, floor: 2 } })
			: fencedHand;
		hand.opening.resolve();
		const reissued = await hand.replyTo(invoke("e1", 2));
		const stale = await hand.replyTo(invoke("e1", 1));
		expect({
			reissued,
			stale,
			ran: [...new Set([fencedHand, hand])].flatMap(({ ran }) => ran),
			states: await hand.states(),
		}).toEqual({
			reissued: "settled",
			stale: "refused:epoch_fenced",
			ran: ["e1"],
			states: [["e1", "result"]],
		});
	});

	it("stays terminal once the issuer genuinely cancelled the left-behind record", async () => {
		const hand = await openHand({ ledger: true });
		await fenceMidWalk(hand);
		await hand.cancel("e1");
		expect({ reissued: await hand.replyTo(invoke("e1", 2)), ran: hand.ran }).toEqual({
			reissued: "terminal",
			ran: [],
		});
	});
});
