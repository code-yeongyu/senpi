/** senpi#3549: a message whose delivery failed can be removed or retried, by the TUI and by any other client. */
import { fauxAssistantMessage, fauxToolCall, type ImageContent } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { type RequeuedInput, SessionPendingInputs, tuiInputId } from "../../../src/core/pending-input-session.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import {
	createHoldTool,
	createLiveInteractiveMode,
	disposeLiveModes,
	ENTER,
} from "../live-interactive-mode-harness.ts";

const ALT_UP = "\x1b[1;3A";
const IMAGE: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };

afterEach(disposeLiveModes);

async function failedInput(images?: readonly ImageContent[]) {
	let queued = 0;
	const requeued: RequeuedInput[] = [];
	const inputs = new SessionPendingInputs({
		sessionManager: SessionManager.inMemory(),
		nextQueuedId: () => `q_${++queued}`,
		restoreRequeued: (restored) => requeued.push(...restored),
	});
	await inputs.admit(
		{ clientMessageId: "client-1", text: "try me", mode: "followUp", ...(images ? { images } : {}) },
		() => undefined,
	);
	await inputs.rejectBeforeDispatch(
		["client-1"],
		{ type: "reject_before_dispatch", reason: "account limit" },
		() => undefined,
	);
	return { inputs, requeued };
}

describe("senpi#3549 control of a failed pending input", () => {
	it("queues a retried input once, however often the same effect is sent", async () => {
		const { inputs, requeued } = await failedInput();
		const retry = { clientMessageId: "client-1", action: "retry", effectId: "effect-1" } as const;

		const first = await inputs.changeFailed(retry);
		const second = await inputs.changeFailed(retry);

		expect([first?.outcome, second?.outcome, second?.replayed]).toEqual(["requeued", "requeued", true]);
		expect(requeued.map(({ clientMessageId, text }) => [clientMessageId, text])).toEqual([["client-1", "try me"]]);
		expect(inputs.current().map((input) => input.state)).toEqual(["queued"]);
	});

	it("neither offers nor accepts a retry that would lose the attachments", async () => {
		const { inputs, requeued } = await failedInput([IMAGE]);

		expect(inputs.current()[0]?.actions).toEqual(["remove", "copy"]);
		const result = await inputs.changeFailed({ clientMessageId: "client-1", action: "retry" });

		expect(result?.outcome).toBe("not_retryable");
		expect(requeued).toEqual([]);
	});

	it("leaves an input that still waits in the queue alone", async () => {
		const { inputs } = await failedInput();
		await inputs.changeFailed({ clientMessageId: "client-1", action: "retry" });

		const result = await inputs.changeFailed({ clientMessageId: "client-1", action: "remove" });

		expect(result?.outcome).toBe("conflict");
		expect(inputs.current().map((input) => input.state)).toEqual(["queued"]);
	});

	it("takes a failed message back into the TUI's editor with the dequeue key", async () => {
		// given a message with an image that failed when its session was opened again
		const hold = createHoldTool();
		const tui = await createLiveInteractiveMode({ persistSession: true, tools: [hold.tool] });
		tui.harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const started = hold.started();
		tui.type("start");
		tui.press(ENTER);
		await started;
		const { session } = tui.harness;
		await session.prompt("typed with image", {
			streamingBehavior: "followUp",
			clientMessageId: tuiInputId(session.sessionId),
			images: [IMAGE],
		});
		const file = session.sessionFile;
		if (file === undefined) throw new Error("the session is not persisted");
		const reopened = await createLiveInteractiveMode({ sessionManager: await SessionManager.open(file) });
		expect((await reopened.harness.session.getPendingInputs()).inputs.map((input) => input.state)).toEqual([
			"failed",
		]);

		// when the user presses the dequeue key
		const removed = reopened.nextReturn("changeFailedInput");
		reopened.press(ALT_UP);
		await removed;

		// then its text is in the editor and it is neither listed nor shown any more
		expect(reopened.editorText()).toBe("typed with image");
		expect((await reopened.harness.session.getPendingInputs()).inputs).toEqual([]);
		expect(reopened.pending()).toEqual([]);

		hold.release();
		await session.waitForIdle();
	});
});
