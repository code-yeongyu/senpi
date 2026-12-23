/**
 * senpi#3549: the TUI shows a queued message through the engine's own projection, the one every RPC client renders.
 * The expected status is read from the engine, so these tests own the parity and not the wording.
 */
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	createHoldTool,
	createLiveInteractiveMode,
	disposeLiveModes,
	ENTER,
	type HoldTool,
	type LiveInteractiveMode,
} from "../live-interactive-mode-harness.ts";

afterEach(disposeLiveModes);

async function createModeWithHeldTurn(): Promise<{ readonly tui: LiveInteractiveMode; readonly hold: HoldTool }> {
	const hold = createHoldTool();
	const tui = await createLiveInteractiveMode({ tools: [hold.tool] });
	tui.harness.setResponses([
		fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const started = hold.started();
	tui.type("start");
	tui.press(ENTER);
	await started;
	return { tui, hold };
}

describe("senpi#3549 TUI pending input projection", () => {
	it("shows the engine's status of a message queued from the TUI", async () => {
		// given a running turn
		const { tui, hold } = await createModeWithHeldTurn();

		// when the user sends a message while it runs
		const queued = tui.nextReturn("prompt");
		tui.type("queued from the TUI");
		tui.press(ENTER);
		await queued;

		// then the engine holds it as a pending input, and the TUI shows the engine's status of it
		const { inputs } = await tui.harness.session.getPendingInputs();
		expect(inputs.map((input) => [input.text, input.state])).toEqual([["queued from the TUI", "queued"]]);
		expect(tui.pending().join("\n")).toContain(inputs[0]?.statusText);

		hold.release();
		await tui.harness.session.waitForIdle();
	});

	it("shows the engine's edited status of a queued message a client changed", async () => {
		// given a message that a client queued during a running turn, visible in the TUI
		const { tui, hold } = await createModeWithHeldTurn();
		const { session } = tui.harness;
		await session.steer("first wording", undefined, { clientMessageId: "client-1" });
		expect(tui.pending().join("\n")).toContain("first wording");

		// when the client edits it while it waits
		const queuedId = session.getQueuedInputs().find((input) => input.clientMessageId === "client-1")?.queuedId;
		if (queuedId === undefined) throw new Error("the client's message is not queued");
		expect(await session.changeQueuedInput(queuedId, "second wording")).toBe("edited");

		// then the TUI shows the new text with the engine's edited status
		const { inputs } = await session.getPendingInputs();
		expect(inputs.map((input) => [input.text, input.state])).toEqual([["second wording", "edited"]]);
		expect(tui.pending().join("\n")).toContain("second wording");
		expect(tui.pending().join("\n")).toContain(inputs[0]?.statusText);

		hold.release();
		await session.waitForIdle();
	});
});
