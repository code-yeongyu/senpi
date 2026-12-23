/** senpi#3549, senpi#6425: the engine records input sent while a finished turn settles, and it waits until settle ends. */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/index.ts";
import { getUserTexts } from "../harness.ts";
import { createLiveInteractiveMode, disposeLiveModes, ENTER } from "../live-interactive-mode-harness.ts";

const ALT_UP = "\x1b[1;3A";

afterEach(disposeLiveModes);

/** A TUI whose first turn ended and whose `agent_settled` handler runs until `release`. */
async function settlingTui() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let settles = 0;
	const tui = await createLiveInteractiveMode({
		extensionFactories: [
			(pi: ExtensionAPI) => {
				pi.on("agent_settled", async () => {
					if (settles++ > 0) return;
					entered.resolve();
					await release.promise;
				});
			},
		],
	});
	tui.harness.setResponses(["one", "two", "three"].map((text) => fauxAssistantMessage(text)));
	tui.type("first");
	tui.press(ENTER);
	await entered.promise;
	const { session } = tui.harness;
	for (const text of ["second", "third"]) {
		const queued = tui.nextReturn("followUp");
		tui.type(text);
		tui.press(ENTER);
		await queued;
	}
	return { tui, session, release: () => release.resolve() };
}

it("records both messages, starts nothing while settle runs, then gives each a turn", async () => {
	const { tui, session, release } = await settlingTui();
	const starts: string[][] = [];
	const finished = Promise.withResolvers<void>();
	session.subscribe((event) => {
		if (event.type === "agent_start") starts.push(getUserTexts(tui.harness));
		if (event.type === "agent_idle" && starts.length === 2) finished.resolve();
	});

	expect(session.readPendingInputs().map(({ text, state }) => [text, state])).toEqual([
		["second", "queued"],
		["third", "queued"],
	]);
	expect(tui.pending().join("\n")).toContain("Queued - sent after this turn");
	expect(tui.harness.faux.state.callCount).toBe(1);

	release();
	await finished.promise;
	expect(starts).toEqual([["first"], ["first", "second"]]);
	expect(getUserTexts(tui.harness)).toEqual(["first", "second", "third"]);
	expect(session.readPendingInputs()).toEqual([]);
});

it("gives both messages back to the editor with the dequeue key and starts no turn for them", async () => {
	const { tui, session, release } = await settlingTui();

	tui.press(ALT_UP);
	expect(tui.editorText()).toBe("second\n\nthird");
	const settled = new Promise<void>((resolve) => {
		session.subscribe((event) => {
			if (event.type === "agent_idle") resolve();
		});
	});
	release();
	await settled;

	expect((await session.getPendingInputs()).inputs).toEqual([]);
	expect(getUserTexts(tui.harness)).toEqual(["first"]);
});
