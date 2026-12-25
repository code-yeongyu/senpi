// senpi#9743: both ends of a remote tool call forget its execution id only when its outcome is confirmed. A hand
// without a ledger forgets it on the session's ack; a hand with a ledger keeps it in the record alone; the session
// forgets it once the transport confirmed its ack frame. A duplicate invoke before the ack is refused, an outcome
// replay no hand recorded is acknowledged again, and 10,000 calls leave no ids behind on either side.
import { describe, expect, it } from "vitest";
import { createAdmissionLine } from "../../src/durable/store-admission.ts";
import type { DurableStore } from "../../src/durable/store.ts";
import { createMemoryStoreMedium, openMemoryStore } from "../../src/durable/store-memory.ts";
import { createExecutionLedger } from "../../src/execution/ledger.ts";
import { createRemoteExecutor } from "../../src/execution/remote-executor.ts";
import { createHandLedger, type HandLedger } from "../../src/execution/remote-hand-ledger.ts";
import { createHandLink, type HandLink } from "../../src/execution/remote-link.ts";
import type { RemoteInvoke, RemoteToolResult } from "../../src/execution/remote-protocol.ts";
import { fakeHandLink } from "./fake-hand-link.ts";

const SCOPE = { id: "s", root: "/work/s" };
const RESULT: RemoteToolResult = { content: [{ type: "text", text: "ran" }], details: {}, isError: false };

const invokeOf = (executionId: string): RemoteInvoke => ({
	kind: "invoke",
	executionId,
	batchId: "b",
	index: 0,
	scope: SCOPE,
	toolCallId: `call-${executionId}`,
	name: "probe",
	arguments: {},
});

const until = async (said: () => boolean, what: string): Promise<void> => {
	for (let turn = 0; turn < 5_000; turn++) {
		if (said()) return;
		await Promise.resolve();
	}
	throw new Error(`not reached: ${what}`);
};

type FakeLink = ReturnType<typeof fakeHandLink>;

function startHand(link: FakeLink, ran: string[], ledger?: HandLedger) {
	return createRemoteExecutor({
		authority: { kind: "self" },
		transport: link.transport,
		...(ledger === undefined ? {} : { ledger }),
		openScope: async () => ({
			run: async (call) => {
				ran.push(call.toolCallId);
				return { content: [{ type: "text", text: "ran" }], details: {} };
			},
			isSequential: () => false,
			dispose: async () => {},
		}),
		onFault: (error) => {
			throw error;
		},
	});
}

function recordLedger(): HandLedger {
	const entries = new Map<string, { state: "running" | "settled" | "acked"; result?: RemoteToolResult }>();
	return {
		admit: async (invoke) => {
			const entry = entries.get(invoke.executionId);
			if (entry === undefined) {
				entries.set(invoke.executionId, { state: "running" });
				return { kind: "run" };
			}
			if (entry.state === "acked")
				return {
					kind: "reply",
					message: { kind: "refused", executionId: invoke.executionId, reason: "result_expired" },
				};
			if (entry.state === "settled" && entry.result !== undefined)
				return {
					kind: "reply",
					message: { kind: "settled", executionId: invoke.executionId, result: entry.result },
				};
			return { kind: "in_flight" };
		},
		settle: async (invoke, result) => {
			const entry = entries.get(invoke.executionId);
			if (entry !== undefined) {
				entry.state = "settled";
				entry.result = result;
			}
			return { kind: "settled", executionId: invoke.executionId, result };
		},
		ack: async (executionId) => {
			const entry = entries.get(executionId);
			if (entry !== undefined) entry.state = "acked";
		},
		recover: async () => [],
	};
}

function durableLedger(store: DurableStore): HandLedger {
	return createHandLedger({
		ledger: createExecutionLedger({ store, epoch: 1, admission: createAdmissionLine() }),
		executor: "hand",
		issuer: "session",
		workspace: "workspace",
		now: () => 1_000,
		leaseMs: 3_600_000,
	});
}

/** One complete call: invoke to the hand, its settled outcome to the session, the session's ack back to the hand. */
async function callOnce(brain: FakeLink, link: HandLink, hand: FakeLink, executionId: string): Promise<void> {
	const pending = link.dispatch(invokeOf(executionId));
	const invoke = brain.sent.at(-1);
	if (invoke?.kind !== "invoke" || invoke.executionId !== executionId) throw new Error("no invoke frame");
	await hand.deliver(invoke, SCOPE.id);
	await until(() => {
		const last = hand.sent.at(-1);
		return last?.kind === "settled" && last.executionId === executionId;
	}, `the hand settled ${executionId}`);
	const settled = hand.sent.at(-1);
	if (settled?.kind !== "settled") throw new Error("no settled frame");
	await brain.deliver(settled, SCOPE.id);
	const reply = await pending;
	if (reply.kind !== "settled") throw new Error(`unexpected reply: ${reply.kind}`);
	reply.ack();
	const ack = brain.sent.at(-1);
	if (ack?.kind !== "ack" || ack.executionId !== executionId) throw new Error("no ack frame");
	await hand.deliver(ack, SCOPE.id);
}

describe("a ledgerless hand forgets a call's id on the session's ack (senpi#9743)", () => {
	it("refuses a duplicate before the ack and runs the id again after it", async () => {
		const hand = fakeHandLink();
		const ran: string[] = [];
		const executor = startHand(hand, ran);
		await executor.ready;
		await hand.deliver(invokeOf("e1"), SCOPE.id);
		await until(() => hand.sent.at(-1)?.kind === "settled", "the first call settled");
		expect(ran).toEqual(["call-e1"]);

		await hand.deliver(invokeOf("e1"), SCOPE.id);
		expect(hand.sent.at(-1)).toEqual({ kind: "refused", executionId: "e1", reason: "duplicate_execution" });
		expect(ran).toEqual(["call-e1"]);

		await hand.deliver({ kind: "ack", executionId: "e1" }, SCOPE.id);
		const beforeRepeat = hand.sent.length;
		await hand.deliver(invokeOf("e1"), SCOPE.id);
		await until(() => hand.sent.length >= beforeRepeat + 1, "the repeat after the ack was answered");
		expect(hand.sent.at(-1)).toMatchObject({ kind: "settled", executionId: "e1" });
		expect(ran).toEqual(["call-e1", "call-e1"]);
	});
});

describe("a call's id ends with its call (senpi#9743)", () => {
	it("forgets 10,000 ledgerless calls on both ends", async () => {
		const brain = fakeHandLink({ inFlight: () => 0 });
		const link = createHandLink(brain.transport);
		const hand = fakeHandLink();
		const ran: string[] = [];
		const executor = startHand(hand, ran);
		await executor.ready;
		const count = 10_000;
		for (let index = 0; index < count; index++) await callOnce(brain, link, hand, `e${index}`);
		await callOnce(brain, link, hand, "e-final");

		const sentBefore = brain.sent.length;
		await brain.deliver({ kind: "settled", executionId: "e0", result: RESULT }, SCOPE.id);
		await brain.deliver({ kind: "settled", executionId: `e${count - 1}`, result: RESULT }, SCOPE.id);
		expect(brain.sent.length).toBe(sentBefore);

		const ranBefore = ran.length;
		await hand.deliver(invokeOf("e0"), SCOPE.id);
		await until(() => ran.length === ranBefore + 1, "e0 runs again on the hand");
		await hand.deliver(invokeOf(`e${count - 1}`), SCOPE.id);
		await until(() => ran.length === ranBefore + 2, "the last of the 10,000 runs again");
	});

	it("keeps 10,000 ledger calls in the record alone, on both ends", async () => {
		const brain = fakeHandLink({ inFlight: () => 0 });
		const link = createHandLink(brain.transport);
		const hand = fakeHandLink();
		const ran: string[] = [];
		const executor = startHand(hand, ran, recordLedger());
		await executor.ready;
		const count = 10_000;
		for (let index = 0; index < count; index++) await callOnce(brain, link, hand, `e${index}`);
		await callOnce(brain, link, hand, "e-final");

		const sentBefore = brain.sent.length;
		await brain.deliver({ kind: "settled", executionId: "e0", result: RESULT }, SCOPE.id);
		expect(brain.sent.length).toBe(sentBefore);
	});

	it("answers a ledger hand's repeat from its record, before and after the ack", async () => {
		const hand = fakeHandLink();
		const ran: string[] = [];
		const executor = startHand(hand, ran, recordLedger());
		await executor.ready;
		await hand.deliver(invokeOf("e1"), SCOPE.id);
		await until(() => hand.sent.at(-1)?.kind === "settled", "the first call settled");

		await hand.deliver(invokeOf("e1"), SCOPE.id);
		await until(() => hand.sent.filter((message) => message.kind === "settled").length === 2, "the record answered");
		expect(ran).toEqual(["call-e1"]);

		await hand.deliver({ kind: "ack", executionId: "e1" }, SCOPE.id);
		await hand.deliver(invokeOf("e1"), SCOPE.id);
		await until(() => hand.sent.at(-1)?.kind === "refused", "the acked repeat was refused");
		expect(hand.sent.at(-1)).toEqual({ kind: "refused", executionId: "e1", reason: "result_expired" });
		expect(ran).toEqual(["call-e1"]);
	});
});

describe("the session's taken outcomes until the transport confirms the ack (senpi#9743)", () => {
	it("keeps a taken outcome while its ack is still in the window and drops it once confirmed", async () => {
		let inFlight = 1;
		const brain = fakeHandLink({ inFlight: () => inFlight });
		const link = createHandLink(brain.transport);
		const take = async (executionId: string): Promise<void> => {
			const pending = link.dispatch(invokeOf(executionId));
			await brain.deliver({ kind: "settled", executionId, result: RESULT }, SCOPE.id);
			const reply = await pending;
			if (reply.kind !== "settled") throw new Error("expected a settled reply");
			reply.ack();
		};
		await take("e1");
		await take("e2");
		const before = brain.sent.length;
		await brain.deliver({ kind: "settled", executionId: "e1", result: RESULT }, SCOPE.id);
		expect(brain.sent.slice(before)).toEqual([{ kind: "ack", executionId: "e1" }]);

		inFlight = 0;
		await take("e3");
		const after = brain.sent.length;
		await brain.deliver({ kind: "settled", executionId: "e1", result: RESULT }, SCOPE.id);
		await brain.deliver({ kind: "settled", executionId: "e2", result: RESULT }, SCOPE.id);
		expect(brain.sent.length).toBe(after);
	});

	it("a durable hand that restarts before recording the ack replays the outcome and is acked again", async () => {
		const medium = createMemoryStoreMedium();
		const firstStore = openMemoryStore(medium);
		await firstStore.claim(0, 1);
		const firstLink = fakeHandLink();
		const firstRan: string[] = [];
		const first = startHand(firstLink, firstRan, durableLedger(firstStore));
		await first.ready;

		let inFlight = 1;
		const brain = fakeHandLink({ inFlight: () => inFlight });
		const link = createHandLink(brain.transport);
		const pending = link.dispatch(invokeOf("e1"));
		const invoke = brain.sent.at(-1);
		if (invoke?.kind !== "invoke") throw new Error("no invoke frame");
		await firstLink.deliver(invoke, SCOPE.id);
		await until(() => firstLink.sent.at(-1)?.kind === "settled", "the first hand settled");
		const settled = firstLink.sent.at(-1);
		if (settled?.kind !== "settled") throw new Error("no settled frame");
		await brain.deliver(settled, SCOPE.id);
		const reply = await pending;
		if (reply.kind !== "settled") throw new Error("expected a settled reply");
		reply.ack();
		expect(brain.sent.at(-1)).toEqual({ kind: "ack", executionId: "e1" });
		const rows = async () =>
			(
				await createExecutionLedger({
					store: openMemoryStore(medium),
					epoch: 1,
					admission: createAdmissionLine(),
				}).scan()
			).map((row) => [row.commandId, row.progress.state]);
		expect(await rows()).toEqual([["e1", "settled"]]);
		await first.close();

		const restartedLink = fakeHandLink();
		const restartedRan: string[] = [];
		const restarted = startHand(restartedLink, restartedRan, durableLedger(openMemoryStore(medium)));
		await restarted.ready;
		const replay = restartedLink.sent.find((message) => message.kind === "settled");
		if (replay === undefined) throw new Error("no replayed outcome");
		const beforeReplay = brain.sent.length;
		await brain.deliver(replay, SCOPE.id);
		expect(brain.sent.slice(beforeReplay)).toEqual([{ kind: "ack", executionId: "e1" }]);
		const ack = brain.sent.at(-1);
		if (ack === undefined) throw new Error("no re-ack frame");
		await restartedLink.deliver(ack, SCOPE.id);
		expect(await rows()).toEqual([["e1", "acked"]]);
		expect([firstRan, restartedRan]).toEqual([["call-e1"], []]);
		inFlight = 0;
	});
});
