import assert from "node:assert/strict";
import { it } from "node:test";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import {
	FRAME_BEGIN,
	FRAME_END,
	LoggingVirtualTerminal,
	ROW_CLEAR,
	SCREEN_CLEAR,
	StaticComponent,
} from "./mux-scrollback-harness.ts";

for (const Renderer of [TuiMainScreen, TuiAltScreen]) {
	it(`${Renderer.name}: paints an empty frame only on first paint, cleanup, resize or force (#9133)`, async (t) => {
		const terminal = new LoggingVirtualTerminal(20, 3);
		const ui = new Renderer(terminal);
		const content = new StaticComponent();
		ui.addChild(content);
		ui.start();
		t.after(() => ui.stop());

		async function paint(expected: string[], force = false): Promise<string> {
			terminal.clearWrites();
			ui.renderNow(force);
			assert.deepEqual(await terminal.flushAndGetViewport(), expected);
			return terminal.getWrites();
		}

		const blank = ["", "", ""];
		// Fullscreen presents inside start(); paint() would discard that first write.
		const first = ui.mode === "fullscreen" ? terminal.getWrites() : await paint(blank);
		assert.deepEqual(await terminal.flushAndGetViewport(), blank);
		assert.ok(first.startsWith(FRAME_BEGIN));
		assert.ok(first.includes(ROW_CLEAR));
		assert.ok(first.endsWith(FRAME_END));
		assert.equal(await paint(blank), "");

		content.lines = ["one", "two"];
		await paint(["one", "two", ""]);
		content.lines = [];
		assert.ok((await paint(blank)).includes(ROW_CLEAR));
		assert.equal(await paint(blank), "");

		terminal.resize(25, 3);
		assert.ok((await paint(blank)).includes(SCREEN_CLEAR));
		assert.equal(await paint(blank), "");
		assert.ok((await paint(blank, true)).includes(SCREEN_CLEAR));
		assert.equal(await paint(blank), "");
	});
}

it("an external diagnostic invalidates even an empty main screen", async (t) => {
	class ObservedTerminal extends LoggingVirtualTerminal {
		onExternalWrite?: () => void;
		observeExternalWrites(listener: () => void): () => void {
			this.onExternalWrite = listener;
			return () => {
				this.onExternalWrite = undefined;
			};
		}
	}
	const terminal = new ObservedTerminal(20, 2);
	const ui = new TuiMainScreen(terminal);
	ui.addChild(new StaticComponent());
	ui.start();
	t.after(() => ui.stop());
	ui.acquireMouseCapture("question");
	ui.renderNow();
	terminal.write("diagnostic");
	terminal.onExternalWrite?.();
	terminal.clearWrites();
	ui.renderNow();
	assert.ok(terminal.getWrites().includes(ROW_CLEAR));
	assert.deepEqual(await terminal.flushAndGetViewport(), ["diagnostic", ""]);
	assert.deepEqual(terminal.getCursorPosition(), { x: 0, y: 1 });
	terminal.clearWrites();
	ui.renderNow();
	assert.equal(terminal.getWrites(), "");
});
