import { setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { defaultEditorTheme } from "../../../../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../../../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../../../core/keybindings.ts";
import { ComposerContainer } from "../chat-viewport.ts";
import { CustomEditor } from "./custom-editor.ts";

const CARET_BLOCK = "\x1b[48;5;253m";

function railEditor(): { editor: CustomEditor; container: ComposerContainer } {
	const keybindings = new KeybindingsManager();
	setKeybindings(keybindings);
	const editor = new CustomEditor(new TuiMainScreen(new VirtualTerminal(80, 24), { showHardwareCursor: false }), defaultEditorTheme, keybindings);
	const rail = editor as { rail?: boolean; minRows?: number };
	rail.rail = true;
	rail.minRows = 1;
	const container = new ComposerContainer();
	container.addChild(editor);
	return { editor, container };
}

afterEach(() => {
	setKeybindings(new KeybindingsManager());
});

describe("CustomEditor composer strip", () => {
	it("draws the rail and its own blinking caret without a prompt glyph", () => {
		const { editor } = railEditor();

		const visible = editor.render(80).join("\n");
		expect(visible).toContain("▌");
		expect(visible).toContain(CARET_BLOCK);
		expect(visible).not.toContain("❯");

		editor.cursorVisible = false;
		expect(editor.render(80).join("\n")).not.toContain(CARET_BLOCK);

		editor.cursorVisible = true;
		expect(editor.render(80).join("\n")).toContain(CARET_BLOCK);
	});

	it("renders no strip at all while its container is hidden", () => {
		const { editor, container } = railEditor();
		editor.setText("draft");

		const before = container.render(80);
		expect(before.join("\n")).toContain("draft");
		expect(before.join("\n")).toContain("▌");

		container.visible = false;
		expect(container.render(80)).toEqual([]);

		container.visible = true;
		expect(container.render(80)).toEqual(before);
	});
});
