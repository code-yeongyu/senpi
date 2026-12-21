import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { Text } from "../src/components/text.ts";
import { getCapabilities, resetCapabilitiesCache, setCapabilities } from "../src/terminal-image.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { FrameTerminal } from "./frame-terminal.ts";

afterEach(() => resetCapabilitiesCache());

class RecordingTerminal extends FrameTerminal {
	output = "";

	override write(data: string): void {
		this.output += data;
		super.write(data);
	}
}

// senpi#9121: a layout root, unlike a Container child, propagates its render error to stop().
it("returns the terminal to the shell exactly once when the fullscreen exit transcript fails", async () => {
	const terminal = new RecordingTerminal(40, 5);
	terminal.write("shell sentinel\r\n");
	const shell = await terminal.flushAndGetViewport();
	setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
	const tui = new TuiAltScreen(terminal);
	const error = new Error("exit transcript failed");
	let stopping = false;
	let attempts = 0;
	tui.setLayoutRoot({
		invalidate() {},
		render() {
			if (!stopping) return ["fullscreen document"];
			attempts++;
			throw error;
		},
	});
	await terminal.frame(() => tui.start());
	assert.equal(terminal.getViewport()[0], "fullscreen document");
	assert.equal(getCapabilities().images, null);

	stopping = true;
	assert.throws(
		() => tui.stop(),
		(caught) => caught === error,
	);
	assert.deepEqual(await terminal.flushAndGetViewport(), shell);
	assert.equal(getCapabilities().images, "iterm2");
	assert.ok(terminal.output.endsWith("\x1b[?2026h\x1b[?1049l\x1b[?25h\x1b[?2026l"));

	tui.stop();
	assert.deepEqual(await terminal.flushAndGetViewport(), shell);
	assert.equal(attempts, 1);

	const regular = new TuiMainScreen(terminal, false);
	regular.addChild(new Text("regular document", 0, 0));
	try {
		await terminal.frame(() => regular.start());
		assert.deepEqual(terminal.getViewport().slice(0, 2), ["shell sentinel", "regular document".padEnd(40)]);
	} finally {
		regular.stop();
	}
	assert.equal(terminal.output.match(/\x1b\[\?1049l/g)?.length, 1);
});
