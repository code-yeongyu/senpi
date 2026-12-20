import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Editor,
	getKeybindings,
	Input,
	KeybindingsManager,
	setKeybindings,
	TUI_KEYBINDINGS,
	TuiAltScreen,
	TuiMainScreen,
} from "../src/index.ts";
import { decodePrintableKey } from "../src/keys.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const shiftBackspace = "\x1b[127;2u";
const shiftDelete = "\x1b[3;2~";

// senpi#9130: bindings take precedence over text, including shifted key reports.
describe("Kitty CSI-u and xterm modifyOtherKeys input", () => {
	for (const Screen of [TuiMainScreen, TuiAltScreen]) {
		it(`displays shifted printables and deletes by grapheme on ${Screen.name}`, async () => {
			const terminal = new VirtualTerminal(20, 4);
			const ui = new Screen(terminal, true);
			const input = new Input();
			ui.addChild(input);
			ui.setFocus(input);
			ui.start();
			try {
				ui.renderNow();
				terminal.sendInput("\x1b[27;2;65~"); // Shift+A
				terminal.sendInput("\x1b[27;2;58~"); // :
				terminal.sendInput("\x1b[98:66;2u"); // Shift+B
				terminal.sendInput("\x1b[98:66;2:3u"); // release
				terminal.sendInput("\x1b[27;5;69~"); // Ctrl+E
				ui.renderNow();
				assert.equal((await terminal.flushAndGetViewport())[0], "> A:B".padEnd(20));
				assert.deepEqual(terminal.getCursorPosition(), { x: 5, y: 0 });

				terminal.sendInput("e\u0301");
				terminal.sendInput(shiftBackspace);
				assert.equal(input.getValue(), "A:B");
				terminal.sendInput("\x1b[27;2;127~"); // xterm Shift+Backspace
				terminal.sendInput("\x01"); // Ctrl+A; Home scrolls the fullscreen viewport
				terminal.sendInput(shiftDelete);
				ui.renderNow();
				assert.equal((await terminal.flushAndGetViewport())[0], "> :".padEnd(20));
				assert.deepEqual(terminal.getCursorPosition(), { x: 2, y: 0 });
			} finally {
				ui.stop({ preserveScreen: true });
			}
		});
	}

	it("deletes instead of inserting DEL when Shift+Backspace is pressed", () => {
		const input = new Input();
		input.handleInput("seed");
		input.handleInput(shiftBackspace);
		assert.equal(input.getValue(), "see");
	});

	it("respects remapped shifted deletion keys in both text controls", () => {
		const original = getKeybindings();
		setKeybindings(
			new KeybindingsManager(TUI_KEYBINDINGS, {
				"tui.editor.deleteCharBackward": "backspace",
				"tui.editor.deleteCharForward": "delete",
				"tui.editor.cursorLineStart": "shift+backspace",
				"tui.editor.cursorLineEnd": "shift+delete",
			}),
		);
		try {
			const editor = new Editor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme);
			for (const field of [new Input(), editor]) {
				field.handleInput("seed");
				field.handleInput(shiftBackspace);
				field.handleInput("<");
				field.handleInput(shiftDelete);
				field.handleInput(">");
				assert.equal(field instanceof Input ? field.getValue() : field.getText(), "<seed>");
			}
		} finally {
			setKeybindings(original);
		}
	});

	it("never decodes C0, DEL or C1 as text, even from a shifted alternate key", () => {
		for (const code of [31, 127, 128, 159, 0x110000]) {
			assert.equal(decodePrintableKey(`\x1b[${code};2u`), undefined);
			assert.equal(decodePrintableKey(`\x1b[97:${code};2u`), undefined);
			assert.equal(decodePrintableKey(`\x1b[27;2;${code}~`), undefined);
		}
		for (const code of [32, 126, 160]) {
			assert.equal(decodePrintableKey(`\x1b[${code}u`), String.fromCodePoint(code));
			assert.equal(decodePrintableKey(`\x1b[27;2;${code}~`), String.fromCodePoint(code));
		}
	});

	it("ignores unmapped Kitty function keys but keeps mapped keypad digits", () => {
		assert.equal(decodePrintableKey("\x1b[57376u"), undefined); // F13
		assert.equal(decodePrintableKey("\x1b[57398;2u"), undefined); // Shift+F35
		assert.equal(decodePrintableKey("\x1b[57399u"), "0");
	});

	it("preserves encoded keys inside ordinary bracketed paste", () => {
		const input = new Input();
		const body = `text${shiftBackspace}\x1b[27;2;65~`;
		input.handleInput(`\x1b[200~${body}\x1b[201~`);
		assert.equal(input.getValue(), body);
	});
});
