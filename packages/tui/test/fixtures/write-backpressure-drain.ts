import assert from "node:assert/strict";
import { ProcessTerminal } from "../../src/terminal.ts";
import { TuiMainScreen } from "../../src/tui-main-screen.ts";
import { assertFrameBalanced, StaticComponent } from "../mux-scrollback-harness.ts";

const writes: string[] = [];
let backpressured = false;
const originalWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array) => {
	writes.push(String(chunk));
	return !backpressured;
}) as typeof process.stdout.write;

const terminal = new ProcessTerminal();
const tui = new TuiMainScreen(terminal, { muxDetector: () => false });
const content = new StaticComponent();
content.lines = ["frame-0"];
tui.addChild(content);
tui.setMaxRenderFps(120);

try {
	tui.start();
	tui.renderNow();
	writes.length = 0;

	backpressured = true;
	content.lines = ["frame-1-trigger"];
	tui.renderNow();
	assert.equal(writes.length, 1, "trigger write should emit once");

	for (let i = 2; i <= 26; i++) {
		content.lines = [`frame-${i}`];
		tui.requestRender(false, "input");
	}
	await new Promise<void>((resolve) => setImmediate(resolve));

	assert.equal(writes.length, 1, `must not write superseded frames while backpressured (got ${writes.length} writes)`);

	backpressured = false;
	process.stdout.emit("drain");
	await new Promise<void>((resolve) => setImmediate(resolve));

	assert.equal(writes.length, 2, "must emit exactly one coalesced frame on drain");
	assert.ok(writes[1]?.includes("frame-26"), "coalesced frame must contain latest state frame-26");
	assert.equal(writes[1]?.includes("frame-10"), false, "superseded intermediate frame-10 must not be written");
	assertFrameBalanced(writes.join(""));
} finally {
	tui.stop();
	process.stdout.write = originalWrite;
}
