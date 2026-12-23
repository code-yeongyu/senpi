/** senpi#3549: what becomes of a message typed into the TUI after a Stop or after its session was opened again. */
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/index.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { getUserTexts } from "../harness.ts";
import {
	createHoldTool,
	createLiveInteractiveMode,
	disposeLiveModes,
	ENTER,
	ESCAPE,
	type LiveInteractiveMode,
} from "../live-interactive-mode-harness.ts";

const ALT_ENTER = "\x1b\r";

afterEach(disposeLiveModes);

async function send(tui: LiveInteractiveMode, text: string, key: string, method: "prompt" | "followUp"): Promise<void> {
	const queued = tui.nextReturn(method);
	tui.type(text);
	tui.press(key);
	await queued;
}

/** Opens the same session file in a second TUI, as a new process would, and lets it answer one prompt. */
async function reopenAndPrompt(tui: LiveInteractiveMode) {
	const file = tui.harness.session.sessionFile;
	if (file === undefined) throw new Error("the session is not persisted");
	const reopened = await createLiveInteractiveMode({ sessionManager: await SessionManager.open(file) });
	const { session } = reopened.harness;
	const waiting = (await session.getPendingInputs()).inputs.map(({ text, state }) => [text, state]);
	const rows = reopened.pending().join("\n");
	reopened.harness.setResponses(["one", "two", "three"].map((text) => fauxAssistantMessage(text)));
	await session.prompt("go on");
	await session.waitForIdle();
	return { waiting, rows, sent: getUserTexts(reopened.harness), left: session.readPendingInputs() };
}

describe("schedules of a message typed into the TUI (senpi#3549)", () => {
	it("Stop, then reopen: the message is in the editor and is never sent by the reopened session", async () => {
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
		await send(tui, "withdrawn", ENTER, "prompt");

		const stopped = tui.nextReturn("stop");
		tui.press(ESCAPE);
		hold.release();
		await stopped;
		expect(tui.editorText()).toBe("withdrawn");
		await tui.harness.session.getPendingInputs();

		const { waiting, rows, sent } = await reopenAndPrompt(tui);
		expect(waiting).toEqual([]);
		expect(rows).toBe("");
		expect(sent).not.toContain("withdrawn");
	});

	it("typed during a compaction, then reopened: the message is shown and sent once", async () => {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const tui = await createLiveInteractiveMode({
			persistSession: true,
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("session_before_compact", async () => {
						reached.resolve();
						await release.promise;
						return { cancel: true };
					});
				},
			],
		});
		const { session } = tui.harness;
		tui.harness.setResponses(["a", "b"].map((text) => fauxAssistantMessage(text)));
		await session.prompt("first");
		await session.prompt("second");
		const compaction = session.compact().catch(() => undefined);
		await reached.promise;
		await send(tui, "typed meanwhile", ALT_ENTER, "followUp");

		const { waiting, rows, sent, left } = await reopenAndPrompt(tui);
		expect(waiting).toEqual([["typed meanwhile", "queued"]]);
		expect(rows).toContain("Follow-up: typed meanwhile");
		expect(sent.filter((text) => text === "typed meanwhile")).toHaveLength(1);
		expect(left).toEqual([]);
		release.resolve();
		await compaction;
	});

	it("sent while a turn settles, then reopened: the message is shown and sent once", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const tui = await createLiveInteractiveMode({
			persistSession: true,
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("agent_settled", async () => {
						entered.resolve();
						await release.promise;
					});
				},
			],
		});
		tui.harness.setResponses(["a", "b"].map((text) => fauxAssistantMessage(text)));
		tui.type("first");
		tui.press(ENTER);
		await entered.promise;
		await send(tui, "sent meanwhile", ENTER, "followUp");

		const { waiting, rows, sent, left } = await reopenAndPrompt(tui);
		expect(waiting).toEqual([["sent meanwhile", "queued"]]);
		expect(rows).toContain("Follow-up: sent meanwhile");
		expect(sent.filter((text) => text === "sent meanwhile")).toHaveLength(1);
		expect(left).toEqual([]);
		release.resolve();
	});
});
