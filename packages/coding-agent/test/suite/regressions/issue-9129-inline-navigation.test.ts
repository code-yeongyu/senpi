import { type Component, getKeybindings, setKeybindings, Text, TuiAltScreen } from "@earendil-works/pi-tui";
import { beforeAll, expect, it } from "vitest";
import { defaultEditorTheme } from "../../../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import type { SessionTreeNode } from "../../../src/core/session-manager.ts";
import { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import { SessionSelectorComponent } from "../../../src/modes/interactive/components/session-selector.ts";
import { TreeSelectorComponent } from "../../../src/modes/interactive/components/tree-selector.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";

beforeAll(() => {
	initTheme("dark");
});

async function checkSelector(selector: Component, selected: () => string | undefined, editKey: string): Promise<void> {
	const previous = getKeybindings();
	const terminal = new VirtualTerminal(120, 40);
	const ui = new TuiAltScreen(terminal);
	ui.addChild(new Text(Array.from({ length: 50 }, (_, i) => `row ${i}`).join("\n"), 0, 0));
	ui.addChild(selector);
	ui.setFocus(selector);
	setKeybindings(new KeybindingsManager());
	ui.start();
	try {
		ui.renderNow();
		const before = await terminal.flushAndGetViewport();
		expect(selected()).toBe("first");
		terminal.sendInput("\x1b[6~");
		ui.renderNow();
		expect(selected()).toBe("last");
		expect((await terminal.flushAndGetViewport())[0]).toBe(before[0]);
		terminal.sendInput(editKey);
		ui.renderNow();
		const editTop = ui.viewportTop;
		terminal.sendInput("\x1b[5~");
		expect(ui.viewportTop).toBeLessThan(editTop);
		terminal.sendInput("\x1b");
		ui.renderNow();
		const listTop = ui.viewportTop;
		terminal.sendInput("\x1b[5~");
		expect(selected()).toBe("first");
		expect(ui.viewportTop).toBe(listTop);
	} finally {
		ui.stop({ preserveScreen: true });
		setKeybindings(previous);
	}
}

it("keeps /resume navigation local except while renaming a session", async () => {
	const sessions = ["first", "last"].map((id, i) => ({
		id,
		path: id,
		cwd: "",
		created: new Date(0),
		modified: new Date(1 - i),
		firstMessage: id,
		allMessagesText: id,
		messageCount: 1,
	}));
	const selector = new SessionSelectorComponent(
		async () => sessions,
		async () => [],
		() => {},
		() => {},
		() => {},
		() => {},
		{ renameSession: async () => {}, keybindings: new KeybindingsManager() },
	);
	await new Promise<void>((resolve) => setImmediate(resolve));
	await checkSelector(selector, () => selector.getSessionList().getSelectedSessionPath(), "\x12");
});

it("keeps /tree navigation local except while editing a label", async () => {
	const tree: SessionTreeNode[] = ["first", "last"].map((id) => ({
		entry: {
			type: "message",
			id,
			parentId: null,
			timestamp: new Date(0).toISOString(),
			message: { role: "user", content: id, timestamp: 0 },
		},
		children: [],
	}));
	const selector = new TreeSelectorComponent(
		tree,
		"first",
		40,
		() => {},
		() => {},
	);
	await checkSelector(selector, () => selector.getTreeList().getSelectedNode()?.entry.id, "L");
});

it("prioritizes a remapped menu page over model cycling only while completing", async () => {
	const previous = getKeybindings();
	const bindings = new KeybindingsManager({ "tui.select.pageDown": "ctrl+p" });
	const terminal = new VirtualTerminal(80, 24);
	const ui = new TuiAltScreen(terminal);
	const editor = new CustomEditor(ui, defaultEditorTheme, bindings);
	let cycles = 0;
	editor.onAction("app.model.cycleForward", () => cycles++);
	editor.setAutocompleteProvider({
		getSuggestions: async () => ({ prefix: "", items: ["first", "last"].map((value) => ({ label: value, value })) }),
		applyCompletion: (_lines, _line, _col, item) => ({
			lines: [item.value],
			cursorLine: 0,
			cursorCol: item.value.length,
		}),
	});
	ui.addChild(editor);
	ui.setFocus(editor);
	setKeybindings(bindings);
	ui.start();
	try {
		terminal.sendInput("\t");
		await new Promise<void>((resolve) => setImmediate(resolve));
		terminal.sendInput("\x10");
		terminal.sendInput("\t");
		expect(cycles).toBe(0);
		expect(editor.getText()).toBe("last");
		terminal.sendInput("\x10");
		expect(cycles).toBe(1);
	} finally {
		ui.stop({ preserveScreen: true });
		setKeybindings(previous);
	}
});
