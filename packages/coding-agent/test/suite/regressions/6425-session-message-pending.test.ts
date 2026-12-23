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
			(await session.getPendingInputs()).inputs.map(({ text, state, requestedMode }) => ({ text, state, requestedMode }));

		session.externalAdmission.admit({ delivery_id: "d-1", text: "from another session", deliverAs });
		const whileWaiting = await listed();

		turn.release();
		await turn.settled;
		await session.waitForIdle();

		expect(whileWaiting).toEqual([{ text: "from another session", state: "queued", requestedMode: deliverAs }]);
		expect(await listed()).toEqual([]);
	});

	it("tells subscribers when it starts to wait", async () => {
		const target = await createHarness({ persistSession: true });
		harnesses.push(target);
		const { session } = target;
		const turn = await holdTurn(target);
		const announced: string[] = [];
		session.subscribe((event) => {
			if (event.type === "pending_input_update")
				for (const change of event.changes) if (change.state === "queued") announced.push(change.text);
		});

		session.externalAdmission.admit({ delivery_id: "d-1", text: "from another session", deliverAs: "followUp" });
		await session.getPendingInputs();

		turn.release();
		await turn.settled;
		await session.waitForIdle();
		expect(announced).toEqual(["from another session"]);
	});
});
