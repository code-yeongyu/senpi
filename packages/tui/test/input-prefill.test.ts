import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Input, TuiAltScreen, TuiMainScreen } from "../src/index.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const undo = "\x1b[45;5u";

// senpi#9131: a prefill ends the previous edit and places the cursor after the new value.
describe("Input.setValue", () => {
	for (const Screen of [TuiMainScreen, TuiAltScreen]) {
		it(`continues a prefilled value on ${Screen.name}`, async () => {
			const terminal = new VirtualTerminal(20, 4);
			const tui = new Screen(terminal, true);
			const input = new Input();
			input.setValue("한글");
			tui.addChild(input);
			tui.setFocus(input);
			tui.start();
			try {
				tui.renderNow();
				terminal.sendInput("Z");
				tui.renderNow();
				const [line] = await terminal.flushAndGetViewport();
				assert.equal(line, `> 한글Z${" ".repeat(13)}`);
				assert.deepEqual(terminal.getCursorPosition(), { x: 7, y: 0 });
			} finally {
				tui.stop({ preserveScreen: true });
			}
		});
	}

	it("undoes new typing separately from a programmatic clear", () => {
		const input = new Input();
		input.handleInput("draft");
		input.setValue("");
		input.handleInput("x");
		input.handleInput(undo);
		assert.equal(input.getValue(), "");
		input.handleInput(undo);
		assert.equal(input.getValue(), "draft");
	});

	it("moves to the end even for an unchanged value, without adding an undo step", () => {
		const input = new Input();
		input.handleInput("draft");
		input.handleInput("\x01"); // Ctrl+A
		input.setValue("draft");
		input.handleInput("!");
		assert.equal(input.getValue(), "draft!");
		input.handleInput(undo);
		assert.equal(input.getValue(), "draft");
		input.handleInput(undo);
		assert.equal(input.getValue(), "");
	});

	it("separates kills and cancels yank-pop across replacements", () => {
		const input = new Input();
		input.handleInput("one two");
		input.handleInput("\x17"); // Ctrl+W
		input.setValue("next");
		input.handleInput("\x17");
		input.handleInput("\x19"); // Ctrl+Y
		assert.equal(input.getValue(), "next");
		input.setValue("replacement");
		input.handleInput("\x1by"); // Alt+Y
		assert.equal(input.getValue(), "replacement");
	});

	it("appends to a shorter secret without making the previous prefill undoable", () => {
		const input = new Input({ secret: true });
		input.setValue("previous");
		input.handleInput("\x01");
		input.setValue("new");
		input.handleInput("!");
		assert.equal(input.getValue(), "new!");
		input.handleInput(undo);
		input.handleInput(undo);
		assert.equal(input.getValue(), "new");
	});
});
