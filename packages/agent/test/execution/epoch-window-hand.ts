// The hand the epoch await-window rows run on (senpi#5729, senpi#8431): a remote executor with a real epoch fence and,
// optionally, a real hand ledger on a memory store whose admission line a row can hold.
import { createAdmissionLine } from "../../src/durable/store-admission.ts";
import { createMemoryStoreMedium, type MemoryStoreMedium, openMemoryStore } from "../../src/durable/store-memory.ts";
import { createExecutionLedger } from "../../src/execution/ledger.ts";
import { createHandEpochFence, HAND_SELF_SENDER } from "../../src/execution/remote-epoch.ts";
import { createRemoteExecutor } from "../../src/execution/remote-executor.ts";
import { createHandLedger } from "../../src/execution/remote-hand-ledger.ts";
import type { RemoteHandMessage, RemoteInvoke } from "../../src/execution/remote-protocol.ts";
import { fakeHandLink } from "./fake-hand-link.ts";

export const invoke = (id: string, epoch = 1): RemoteInvoke => ({
	kind: "invoke",
	epoch,
	executionId: id,
	batchId: "b",
	index: 0,
	scope: { id: "s", root: "/work/s" },
	toolCallId: id,
	name: "probe",
	arguments: {},
});
export const settleMicrotasks = async (): Promise<void> => {
	for (let turn = 0; turn < 64; turn++) await Promise.resolve();
};

export async function openHand(options: {
	readonly ledger: boolean;
	readonly sequential?: boolean;
	/** A medium a previous hand wrote: this hand is that hand restarted, on the floor it recorded. */
	readonly restartOn?: { readonly medium: MemoryStoreMedium; readonly floor: number };
}) {
	const medium = options.restartOn?.medium ?? createMemoryStoreMedium();
	const store = openMemoryStore(medium);
	if (options.restartOn === undefined) await store.claim(0, 1);
	const admission = createAdmissionLine();
	const ledger = createExecutionLedger({ store, epoch: 1, admission });
	const fence = createHandEpochFence({ ownerOf: () => HAND_SELF_SENDER, durable: { store, epoch: 1, admission } });
	const opening = Promise.withResolvers<void>();
	const bodies = new Map<string, PromiseWithResolvers<void>>();
	const ran: string[] = [];
	const link = fakeHandLink();
	const executor = createRemoteExecutor({
		authority: { kind: "self" },
		transport: link.transport,
		fence,
		...(options.ledger
			? {
					ledger: createHandLedger({
						ledger,
						executor: "hand",
						issuer: "session",
						workspace: "workspace",
						now: () => 1_000,
						leaseMs: 3_600_000,
					}),
				}
			: {}),
		openScope: async () => {
			await opening.promise;
			return {
				run: async (call) => {
					ran.push(call.toolCallId);
					await bodies.get(call.toolCallId)?.promise;
					return { content: [{ type: "text", text: "ran" }], details: {} };
				},
				isSequential: () => options.sequential === true,
				dispose: async () => {},
			};
		},
		onFault: (error) => {
			throw error;
		},
	});
	await executor.ready;
	await link.deliver({ kind: "floor", epoch: options.restartOn?.floor ?? 1 }, "s");
	const holdAdmission = (): (() => void) => {
		const held = Promise.withResolvers<void>();
		void admission.admit(() => held.promise);
		return () => held.resolve();
	};
	const outcome = (executionId: string): string => {
		const reply = link.sent.findLast(
			(message: RemoteHandMessage) => "executionId" in message && message.executionId === executionId,
		);
		return reply?.kind === "refused" ? `refused:${reply.reason}` : (reply?.kind ?? "none");
	};
	const untilReply = async (executionId: string): Promise<void> => {
		while (outcome(executionId) === "none") await link.sentCount(link.sent.length + 1);
	};
	const states = async () =>
		(await ledger.scan()).map(({ commandId, progress }) => [
			commandId,
			progress.state === "settled" ? progress.outcome.reason : progress.state,
		]);
	const raise = () => fence.raise("s", 2, HAND_SELF_SENDER);
	const bodyGate = (id: string) => {
		const gate = Promise.withResolvers<void>();
		bodies.set(id, gate);
		return () => gate.resolve();
	};
	const cancel = (executionId: string) =>
		ledger.apply({
			key: { issuer: "session", commandId: executionId },
			generation: 1,
			actor: { id: "session" },
			now: 1_000,
			event: { kind: "cancel" },
		});
	/** Delivers a frame and resolves with the first reply about `executionId` sent after it. */
	const replyTo = async (message: RemoteInvoke): Promise<string> => {
		const before = link.sent.length;
		await link.deliver(message);
		while (!link.sent.slice(before).some((sent) => "executionId" in sent && sent.executionId === message.executionId))
			await link.sentCount(link.sent.length + 1);
		return outcome(message.executionId);
	};
	return { medium, link, opening, ran, outcome, untilReply, states, raise, holdAdmission, bodyGate, cancel, replyTo };
}

export type Hand = Awaited<ReturnType<typeof openHand>>;

/** The old owner's `e1` passes its check, then the floor rises to 2 between two steps of its ledger walk. */
export async function fenceMidWalk(hand: Hand): Promise<void> {
	hand.opening.resolve();
	const release = hand.holdAdmission();
	const pending = hand.link.deliver(invoke("e1"));
	await settleMicrotasks();
	const raised = hand.raise();
	release();
	await Promise.all([pending, raised]);
}
