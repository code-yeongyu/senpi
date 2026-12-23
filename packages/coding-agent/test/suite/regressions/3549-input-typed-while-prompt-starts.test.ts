/** senpi#3549: input typed while a prompt is still starting goes to the engine, not to a list of the TUI. */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/index.ts";
import { getUserTexts } from "../harness.ts";
import { createLiveInteractiveMode, disposeLiveModes, ENTER } from "../live-interactive-mode-harness.ts";

afterEach(disposeLiveModes);

/** A TUI whose first prompt is held in its `input` handler, before its turn starts. */
async function startingTui() {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let held = false;
	const hold = async () => {
		if (held) return;
		held = true;
		reached.resolve();
		await release.promise;
	};
	const tui = await createLiveInteractiveMode({
		extensionFactories: [
			(pi: ExtensionAPI) => {
				pi.on("input", async () => {
					await hold();
					return { action: "continue" as const };
				});
			},
		],
	});
	tui.harness.setResponses(["one", "two"].map((text) => fauxAssistantMessage(text)));
	tui.type("first");
	tui.press(ENTER);
	await reached.promise;
	return { tui, release: () => release.resolve() };
}

it("records and shows a message typed while the first prompt is still starting, then sends both in order", async () => {
	const { tui, release } = await startingTui();
	const { session } = tui.harness;
	const queued = tui.nextReturn("prompt");
	tui.type("second");
	tui.press(ENTER);
	const answered = new Promise<void>((resolve) => {
		session.subscribe((event) => {
			if (event.type === "agent_settled") resolve();
		});
	});
	await queued;

	expect(session.readPendingInputs().map(({ text, state }) => [text, state])).toEqual([["second", "queued"]]);
	expect(tui.pending().join("\n")).toContain("Steering: second");

	release();
	await answered;
	expect(getUserTexts(tui.harness)).toEqual(["first", "second"]);
	expect(session.readPendingInputs()).toEqual([]);
});
