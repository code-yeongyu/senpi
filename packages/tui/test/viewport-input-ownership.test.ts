import assert from "node:assert/strict";
import { it } from "node:test";
import { Editor } from "../src/components/editor.ts";
import { SelectList } from "../src/components/select-list.ts";
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "../src/keybindings.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { StaticComponent } from "./mux-scrollback-harness.ts";
import { defaultEditorTheme, defaultSelectListTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const pageUp = "\x1b[5~";
const pageDown = "\x1b[6~";
const items = Array.from({ length: 8 }, (_, i) => ({ label: `item${i}`, value: `item${i}` }));

function transcript(): StaticComponent {
	const component = new StaticComponent();
	component.lines = Array.from({ length: 20 }, (_, i) => `\x1b]133;A\x07row ${i}`);
	return component;
}

it("gives remapped page keys and prompt jumps to the focused owner without redirecting wheel input", async () => {
	const previous = getKeybindings();
	const terminal = new VirtualTerminal(20, 6);
	const ui = new TuiAltScreen(terminal);
	const inputs: string[] = [];
	const owner = {
		capturesViewportInput: true,
		wantsKeyRelease: false,
		render: () => [],
		invalidate() {},
		handleInput: (data: string) => inputs.push(data),
	};
	ui.addChild(transcript());
	ui.addChild(owner);
	ui.setFocus(owner);
	setKeybindings(
		new KeybindingsManager(TUI_KEYBINDINGS, {
			"tui.altScreen.pageUp": "ctrl+p",
			"tui.altScreen.pageDown": "ctrl+n",
		}),
	);
	ui.start();
	try {
		ui.renderNow();
		const before = await terminal.flushAndGetViewport();
		assert.equal(before[0], "row 14");
		const keys = ["\x10", "\x0e", "\x1b[1;6A", "\x1b[1;6B"];
		const release = "\x1b[112;5:3u";
		for (const key of keys) {
			terminal.sendInput(key);
			assert.equal(ui.viewportTop, 14);
		}
		terminal.sendInput(release);
		assert.deepEqual(inputs, keys);
		owner.wantsKeyRelease = true;
		terminal.sendInput(release);
		ui.renderNow();
		assert.deepEqual(await terminal.flushAndGetViewport(), before);
		terminal.sendInput("\x1b[<64;1;1M");
		assert.ok(ui.viewportTop < 14);
		owner.capturesViewportInput = false;
		terminal.sendInput("\x1bOH");
		terminal.sendInput("\x0e");
		ui.renderNow();
		assert.equal((await terminal.flushAndGetViewport())[0], "row 2");
		assert.deepEqual(inputs, [...keys, release]);
	} finally {
		ui.stop({ preserveScreen: true });
		setKeybindings(previous);
	}
});

it("pages a focused select list by the visible count and notifies only on changes", async () => {
	const terminal = new VirtualTerminal(32, 8);
	const ui = new TuiAltScreen(terminal);
	const list = new SelectList(items, 3, defaultSelectListTheme);
	const changes: string[] = [];
	list.onSelectionChange = (item) => changes.push(item.value);
	ui.addChild(transcript());
	ui.addChild(list);
	ui.setFocus(list);
	ui.start();
	try {
		ui.renderNow();
		const top = ui.viewportTop;
		for (const key of [pageDown, pageDown, pageDown, pageDown, pageUp, pageUp, pageUp, pageUp]) {
			terminal.sendInput(key);
			assert.equal(ui.viewportTop, top);
		}
		assert.deepEqual(changes, ["item3", "item6", "item7", "item4", "item1", "item0"]);
		list.setFilter("item7");
		terminal.sendInput(pageDown);
		ui.renderNow();
		assert.ok((await terminal.flushAndGetViewport()).includes("→ item7"));
		assert.equal(changes.length, 6);
	} finally {
		ui.stop({ preserveScreen: true });
	}
});

for (const Screen of [TuiMainScreen, TuiAltScreen]) {
	it(`${Screen.name}: pages an open completion menu, returning navigation on accept`, async () => {
		const terminal = new VirtualTerminal(32, 12);
		const ui = new Screen(terminal, true);
		const editor = new Editor(ui, defaultEditorTheme, { autocompleteMaxVisible: 3 });
		editor.setAutocompleteProvider({
			getSuggestions: async () => ({ items, prefix: "" }),
			applyCompletion: (_lines, _line, _col, item) => ({
				lines: [item.value],
				cursorLine: 0,
				cursorCol: item.value.length,
			}),
		});
		ui.addChild(transcript());
		ui.addChild(editor);
		ui.setFocus(editor);
		ui.start();
		try {
			terminal.sendInput("\t");
			await new Promise<void>((resolve) => setImmediate(resolve));
			ui.renderNow();
			const menu = await terminal.flushAndGetViewport();
			assert.ok(menu.some((line) => line.includes("→ item0")));
			for (const key of [pageDown, pageDown, pageUp]) terminal.sendInput(key);
			ui.renderNow();
			const paged = await terminal.flushAndGetViewport();
			assert.equal(paged[0], menu[0]);
			assert.ok(paged.some((line) => line.includes("→ item3")));
			terminal.sendInput("\t");
			ui.renderNow();
			assert.equal(editor.getText(), "item3");
			assert.equal(editor.isShowingAutocomplete(), false);
			if (ui instanceof TuiAltScreen) {
				const top = ui.viewportTop;
				terminal.sendInput(pageUp);
				assert.equal(ui.viewportTop, top - 8);
			}
		} finally {
			ui.stop({ preserveScreen: true });
		}
	});
}
