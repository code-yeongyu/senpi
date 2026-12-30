import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

// senpi#6425: a message another session sends during a turn waits in the queue, so every surface must be able to show it
// as pending until a turn takes it.

const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

async function holdTurn(target: Harness): Promise<{ release: () => void; settled: Promise<void> }> {
	const gate = Promise.withResolvers<void>();
	target.setResponses([
		async () => {
			await gate.promise;
			return fauxAssistantMessage("first reply");
		},
		fauxAssistantMessage("second reply"),
	]);
	const started = Promise.withResolvers<void>();
	const unsubscribe = target.session.subscribe((event) => {
		if (event.type !== "agent_start") return;
		unsubscribe();
		started.resolve();
	});
	const settled = target.session.prompt("start work");
	await started.promise;
	return { release: () => gate.resolve(), settled };
}

describe("a message from another session that waits for a turn (senpi#6425)", () => {
	it.each(["steer", "followUp"] as const)("is listed as a pending %s until a turn takes it", async (deliverAs) => {
		const target = await createHarness({ persistSession: true });
		harnesses.push(target);
		const { session } = target;
		const turn = await holdTurn(target);
		const listed = async () =>
			(await session.getPendingInputs()).inputs.map(({ text, state, requestedMode }) => ({
				text,
				state,
				requestedMode,
			}));

		const answer = session.externalAdmission.admit({
			delivery_id: "d-1",
			text: "from another session",
			deliverAs,
			expected_turn_id: session.externalAdmission.turnEpoch,
		});
		const whileWaiting = await listed();

		turn.release();
		await turn.settled;
		await session.waitForIdle();

		expect(answer.kind).toBe(deliverAs === "steer" ? "steered" : "queued");
		expect(whileWaiting).toEqual([{ text: "from another session", state: "queued", requestedMode: deliverAs }]);
		expect(await listed()).toEqual([]);
	});

	it("announces the wait and the delivery, in one rising cursor with typed input", async () => {
		const target = await createHarness({ persistSession: true });
		harnesses.push(target);
		const { session } = target;
		const turn = await holdTurn(target);
		const changes: { text: string; state: string }[] = [];
		const cursors: number[] = [];
		session.subscribe((event) => {
			if (event.type !== "pending_input_update") return;
			cursors.push(event.cursor);
			for (const { text, state } of event.changes) changes.push({ text, state });
		});

		session.externalAdmission.admit({ delivery_id: "d-1", text: "from another session", deliverAs: "followUp" });
		await session.followUp("typed", undefined, { clientMessageId: "typed-1" });
		session.externalAdmission.admit({ delivery_id: "d-2", text: "another one", deliverAs: "followUp" });
		const snapshot = await session.getPendingInputs();
		expect(snapshot.inputs.map((input) => input.text).sort()).toEqual([
			"another one",
			"from another session",
			"typed",
		]);
		expect(snapshot.throughCursor).toBe(cursors.at(-1));

		turn.release();
		await turn.settled;
		await session.waitForIdle();
		expect(cursors).toEqual([...new Set(cursors)].sort((a, b) => a - b));
		for (const text of ["from another session", "another one"]) {
			expect(changes.filter((change) => change.text === text).map((change) => change.state)).toEqual([
				"queued",
				"delivered",
			]);
		}
	});

	it("can be copied but not edited or removed, and leaves the list when the queue is cleared", async () => {
		const target = await createHarness({ persistSession: true });
		harnesses.push(target);
		const { session } = target;
		const turn = await holdTurn(target);

		session.externalAdmission.admit({ delivery_id: "d-1", text: "from another session", deliverAs: "followUp" });
		expect(session.readPendingInputs().map((input) => input.actions)).toEqual([["copy"]]);
		session.clearQueue();
		expect(session.readPendingInputs()).toEqual([]);

		turn.release();
		await turn.settled;
	});
});
