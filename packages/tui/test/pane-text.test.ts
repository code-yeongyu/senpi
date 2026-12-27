import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Text } from "../src/components/text.ts";
import { type FrameMark, markFrame, type PaneText, placeAfterPaneText } from "../src/pane-text.ts";
import type { ScreenPosition } from "../src/resize-placement.ts";
import { TUI } from "../src/tui.ts";
import { LoggingVirtualTerminal, muxOptions, StaticComponent } from "./mux-scrollback-harness.ts";

const mark = (rows: string[], top: number): FrameMark => {
	const [made] = markFrame([], rows, top, 0);
	assert.ok(made);
	return made;
};
const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `row ${from + i} of the text`);

/** Like tmux: the pane has its new size at once, the program hears about it later. */
class LatePane extends LoggingVirtualTerminal {
	private told = { columns: 60, rows: 20 };

	override get columns(): number {
		return this.told?.columns ?? 60;
	}

	override get rows(): number {
		return this.told?.rows ?? 20;
	}

	tell(columns: number, rows: number): void {
		this.told = { columns, rows };
	}

	async queryResizedCursor(): Promise<ScreenPosition> {
		await this.flush();
		// A wrong cursor, as tmux reports it now and then after wide characters.
		return { row: 1, column: 40 };
	}

	async readPane(): Promise<PaneText> {
		const shown = this.getScrollBuffer();
		return { columns: this.columns, height: this.getViewport().length, rows: shown };
	}
}

describe("the text in a pane after a resize (oh-my-openagent#18077)", () => {
	it("repaints the screen from its first row when the missing one belongs below it", () => {
		const next = [...rows(0, 40), "─────", "> "];
		const pane = { columns: 60, height: 10, rows: [...rows(0, 25), "> ", "", "", "", ""] };
		assert.deepEqual(placeAfterPaneText(pane, mark(rows(0, 20), 10), next), { next: 20, screenRow: 0, left: 0 });
	});

	it("starts at the top of the screen when the missing row belongs into the history", () => {
		const next = [...rows(0, 40), "> "];
		const pane = { columns: 60, height: 5, rows: [...rows(0, 15), ...rows(30, 40), "> "] };
		assert.deepEqual(placeAfterPaneText(pane, mark(rows(0, 12), 5), next), { next: 15, screenRow: 0, left: 0 });
	});

	it("leaves what is there when nothing of the frame is found", () => {
		const pane = { columns: 60, height: 6, rows: ["$ other", "text", "", "", "", ""] };
		const next = [...rows(0, 8), "> "];
		assert.deepEqual(placeAfterPaneText(pane, mark(rows(0, 8), 2), next), { next: 2, screenRow: 2, left: 0 });
	});

	it("starts only where a row begins in the pane and in the frame", () => {
		const words = "one two three four five six seven eight nine ten";
		const pane = {
			columns: 20,
			height: 5,
			rows: ["head", "one two three four", "five six seven eight", "nine ten", "> "],
		};
		const next = ["head", "one two three four five six", "seven eight nine ten", "tail", "> "];
		assert.deepEqual(placeAfterPaneText(pane, mark(["head", words], 1), next), { next: 1, screenRow: 1, left: 0 });
	});

	it("keeps the newest frame from before a resize could have damaged one", () => {
		let marks: FrameMark[] = [];
		for (const now of [0, 100, 450, 700, 900]) marks = markFrame(marks, rows(0, 5), 0, now);
		assert.deepEqual(
			marks.map(({ at }) => at),
			[100, 450, 700, 900],
		);
	});

	it("loses no row that was written while the size was not known yet", async () => {
		const terminal = new LatePane(60, 20);
		const ui = new TUI(terminal, muxOptions());
		const editor = new StaticComponent();
		editor.render = (width) => ["─".repeat(width), "> \x1b_pi:c\x07", "─".repeat(width)];
		const lines = Array.from({ length: 80 }, (_, i) => `LINE-${String(i).padStart(2, "0")}`);
		const add = (from: number, to: number) => {
			ui.removeChild(editor);
			for (const line of lines.slice(from, to)) ui.addChild(new Text(line, 1, 0));
			ui.addChild(editor);
			ui.requestRender();
			return terminal.waitForRender();
		};
		ui.start();
		try {
			await add(0, 30);
			let at = 30;
			for (const [columns, rowCount] of [
				[40, 8],
				[60, 20],
				[30, 12],
				[60, 24],
				[50, 6],
			]) {
				terminal.resize(columns, rowCount);
				for (const until of [at + 3, at + 6, at + 10]) {
					await add(at, until);
					at = until;
				}
				terminal.tell(columns, rowCount);
				ui.requestRender();
				await terminal.waitForRender();
			}
			const shown = new Set(
				terminal
					.getScrollBuffer()
					.join("\n")
					.match(/LINE-\d\d/g),
			);
			assert.deepEqual(
				lines.filter((line) => !shown.has(line)),
				[],
			);
		} finally {
			ui.stop();
		}
	});
});
