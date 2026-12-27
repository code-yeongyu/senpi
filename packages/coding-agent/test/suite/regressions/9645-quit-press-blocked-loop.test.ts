import { type EditorTheme, TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";

type QuitContext = {
	editor: CustomEditor;
	clearEditor: () => void;
	shutdown: () => Promise<void>;
};

const handleCtrlC = Reflect.get(InteractiveMode.prototype, "handleCtrlC") as (this: QuitContext) => void;

const plain = (text: string) => text;
const editorTheme: EditorTheme = {
	borderColor: plain,
	selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain },
};

function createQuitContext() {
	const editor = new CustomEditor(new TUI(new VirtualTerminal(80, 24)), editorTheme, new KeybindingsManager());
	return { editor, clearEditor: vi.fn(() => editor.setText("")), shutdown: vi.fn(async () => {}) };
}

describe("InteractiveMode Ctrl+C twice", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("clears the editor on the first press and quits on the second", () => {
		const context = createQuitContext();

		handleCtrlC.call(context);
		expect(context.clearEditor).toHaveBeenCalledTimes(1);
		expect(context.shutdown).not.toHaveBeenCalled();

		vi.advanceTimersByTime(300);
		handleCtrlC.call(context);
		expect(context.clearEditor).toHaveBeenCalledTimes(1);
		expect(context.shutdown).toHaveBeenCalledTimes(1);
	});

	// senpi#9645
	it("quits when the event loop was blocked between the presses", () => {
		const context = createQuitContext();
		handleCtrlC.call(context);

		// Two seconds pass and no timer runs. The overdue timer then runs before the waiting press is read.
		vi.setSystemTime(Date.now() + 2_000);
		vi.advanceTimersToNextTimer();
		handleCtrlC.call(context);

		expect(context.shutdown).toHaveBeenCalledTimes(1);
	});

	it.each<[string, (editor: CustomEditor) => void]>([
		["typed text", (editor) => editor.handleInput("a")],
		["a long paste, shown as a marker", (editor) => editor.handleInput(`\x1b[200~${"line\n".repeat(50)}\x1b[201~`)],
		["a pasted image, shown as a marker", (editor) => void editor.insertImageMarker()],
	])("clears %s that came between the presses, and quits on the next press", (_input, type) => {
		const context = createQuitContext();
		handleCtrlC.call(context);

		vi.setSystemTime(Date.now() + 10_000);
		vi.advanceTimersToNextTimer();
		type(context.editor);
		expect(context.editor.getText()).not.toBe("");
		handleCtrlC.call(context);
		expect(context.shutdown).not.toHaveBeenCalled();
		expect(context.editor.getText()).toBe("");

		// The clearing press opens a whole window of its own.
		vi.advanceTimersByTime(300);
		handleCtrlC.call(context);
		expect(context.shutdown).toHaveBeenCalledTimes(1);
	});

	it("clears the editor again when the second press comes late", () => {
		const context = createQuitContext();
		handleCtrlC.call(context);

		vi.advanceTimersByTime(1_000);
		handleCtrlC.call(context);

		expect(context.clearEditor).toHaveBeenCalledTimes(2);
		expect(context.shutdown).not.toHaveBeenCalled();
	});
});
