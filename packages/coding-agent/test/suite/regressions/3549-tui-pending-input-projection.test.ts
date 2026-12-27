/**
 * senpi#3549: the TUI shows a queued message through the engine's own projection, the one every RPC client renders.
 * The expected status is read from the engine, so these tests own the parity and not the wording.
 */
import { fauxAssistantMessage, fauxToolCall, type ImageContent } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { tuiInputId } from "../../../src/core/pending-input-session.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import {
	createHoldTool,
	createLiveInteractiveMode,
	disposeLiveModes,
	ENTER,
	type HoldTool,
	type LiveInteractiveMode,
} from "../live-interactive-mode-harness.ts";

afterEach(disposeLiveModes);

async function createModeWithHeldTurn(
	options: { readonly persistSession?: boolean } = {},
): Promise<{ readonly tui: LiveInteractiveMode; readonly hold: HoldTool }> {
	const hold = createHoldTool();
	const tui = await createLiveInteractiveMode({ ...options, tools: [hold.tool] });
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

	it("still shows a message an extension queued without an id", async () => {
		const { tui, hold } = await createModeWithHeldTurn();
		const { session } = tui.harness;

		await session.followUp("from an extension");

		expect(session.readPendingInputs()).toEqual([]);
		expect(tui.pending().join("\n")).toContain("Follow-up: from an extension");

		hold.release();
		await session.waitForIdle();
	});

	it("queues typed text again when the session reopens, and fails input whose image was not kept", async () => {
		// given two TUI inputs, one with an image, still queued when the session file is opened again
		const { tui, hold } = await createModeWithHeldTurn({ persistSession: true });
		const { session } = tui.harness;
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		await session.prompt("typed text", {
			streamingBehavior: "followUp",
			clientMessageId: tuiInputId(session.sessionId),
		});
		await session.prompt("typed with image", {
			streamingBehavior: "followUp",
			clientMessageId: tuiInputId(session.sessionId),
			images: [image],
		});
		const file = session.sessionFile;
		if (file === undefined) throw new Error("the session is not persisted");

		// when another TUI opens it
		const reopened = await createLiveInteractiveMode({ sessionManager: await SessionManager.open(file) });
		const { inputs } = await reopened.harness.session.getPendingInputs();

		// then the text waits in the queue again and the other one says it was not sent
		expect(inputs.map((input) => [input.text, input.state])).toEqual([
			["typed text", "queued"],
			["typed with image", "failed"],
		]);
		expect(reopened.harness.session.getFollowUpMessages()).toEqual(["typed text"]);

		hold.release();
		await session.waitForIdle();
	});

	it("shows what the record holds when the session opens, though no event announces it", async () => {
		// given a TUI input that fails as its session opens, before anything reports changes
		const { tui, hold } = await createModeWithHeldTurn({ persistSession: true });
		const { session } = tui.harness;
		await session.prompt("typed with image", {
			streamingBehavior: "followUp",
			clientMessageId: tuiInputId(session.sessionId),
			images: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
		});
		const file = session.sessionFile;
		if (file === undefined) throw new Error("the session is not persisted");

		// when another TUI opens it
		const reopened = await createLiveInteractiveMode({ sessionManager: await SessionManager.open(file) });
		const { inputs } = await reopened.harness.session.getPendingInputs();

		// then the TUI shows the message and its status
		expect(inputs.map((input) => input.state)).toEqual(["failed"]);
		expect(reopened.pending().join("\n")).toContain("typed with image");
		expect(reopened.pending().join("\n")).toContain(inputs[0]?.statusText);

		hold.release();
		await session.waitForIdle();
	});

	it("leaves a message typed into the original with the original when the session is forked", async () => {
		// given a message typed into a session and still queued there
		const { tui, hold } = await createModeWithHeldTurn({ persistSession: true });
		const { session } = tui.harness;
		const queued = tui.nextReturn("prompt");
		tui.type("typed into the original");
		tui.press(ENTER);
		await queued;
		const file = session.sessionFile;
		if (file === undefined) throw new Error("the session is not persisted");

		// when a fork of its file opens
		const { sessionManager } = session;
		const fork = SessionManager.forkFrom(file, sessionManager.getCwd(), sessionManager.getHomeSessionDir());
		const forked = await createLiveInteractiveMode({ sessionManager: fork });

		// then only the original still has the message
		expect((await forked.harness.session.getPendingInputs()).inputs).toEqual([]);
		expect(forked.harness.session.getQueuedInputs()).toEqual([]);
		expect((await session.getPendingInputs()).inputs.map((input) => input.text)).toEqual(["typed into the original"]);

		hold.release();
		await session.waitForIdle();
	});
});
