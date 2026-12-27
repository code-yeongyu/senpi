import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Text } from "../src/components/text.ts";
import { placeAfterResize, type ScreenPosition, withoutTrailingBlanks } from "../src/resize-placement.ts";
import { TUI } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import {
	FRAME_BEGIN,
	LoggingVirtualTerminal,
	muxOptions,
	nonMuxOptions,
	SCREEN_CLEAR,
	SCROLLBACK_CLEAR,
	StaticComponent,
} from "./mux-scrollback-harness.ts";

/** A pane whose multiplexer reports the cursor. It pulls rows back only while the cursor is on the bottom row. */
class PaneTerminal extends LoggingVirtualTerminal {
	queries = 0;

	async queryResizedCursor(): Promise<ScreenPosition | undefined> {
		this.queries++;
		await this.flush();
		// xterm.js can leave the cursor one row off when rows above it wrap; tmux and herdr-core keep it on its row.
		const row = this.getViewport().findLastIndex((line) => line.startsWith(">")) + 1;
		return { row, column: this.getCursorPosition().x + 1 };
	}
}

/** A pane that answers when the test says so. */
class HeldPaneTerminal extends LoggingVirtualTerminal {
	queries = 0;
	answer: (position: ScreenPosition | undefined) => void = () => {};

	queryResizedCursor(): Promise<ScreenPosition | undefined> {
		this.queries++;
		return new Promise((resolve) => {
			this.answer = resolve;
		});
	}
}

const LINES = Array.from({ length: 60 }, (_, i) => `LINE-${String(i).padStart(2, "0")}`);
const PARAGRAPH = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen";

/** A transcript with a rewrapping paragraph above an editor of three rows, whose cursor is on the middle one. */
function transcript(terminal: LoggingVirtualTerminal): { ui: TUI; editor: StaticComponent } {
	const ui = new TUI(terminal, muxOptions());
	for (const [i, line] of LINES.entries()) ui.addChild(new Text(i % 7 === 3 ? `${line} ${PARAGRAPH}` : line, 1, 0));
	const editor = new StaticComponent();
	editor.render = (width) => ["─".repeat(width), "> \x1b_pi:c\x07", "─".repeat(width)];
	ui.addChild(editor);
	ui.start();
	return { ui, editor };
}

async function shown(terminal: LoggingVirtualTerminal): Promise<string[]> {
	await terminal.waitForRender();
	return [
		...terminal
			.getScrollBuffer()
			.join("\n")
			.matchAll(/LINE-\d\d/g),
	].map(([line]) => line);
}

describe("a multiplexer pane that is resized (oh-my-openagent#18077)", () => {
	for (const [name, sizes] of Object.entries({
		"a phone's size and back": [
			[53, 12],
			[100, 40],
			[53, 12],
			[100, 40],
		],
		"other heights": [
			[100, 12],
			[100, 40],
			[100, 25],
			[100, 40],
		],
		"other widths": [
			[60, 40],
			[30, 40],
			[100, 40],
			[45, 40],
			[100, 40],
		],
	})) {
		it(`keeps every line once and in order through ${name}`, async () => {
			const terminal = new PaneTerminal(100, 40);
			const { ui } = transcript(terminal);
			try {
				assert.deepEqual(await shown(terminal), LINES);
				terminal.clearWrites();
				for (const [columns, rows] of sizes) {
					terminal.resize(columns, rows);
					assert.deepEqual(await shown(terminal), LINES, `at ${columns}x${rows}`);
				}
				for (const clear of [SCREEN_CLEAR, SCROLLBACK_CLEAR]) assert.ok(!terminal.getWrites().includes(clear));
			} finally {
				ui.stop();
			}
		});
	}

	it("goes on below what the terminal kept", async () => {
		const terminal = new PaneTerminal(100, 40);
		const { ui, editor } = transcript(terminal);
		try {
			await shown(terminal);
			for (const [columns, rows] of [
				[53, 12],
				[100, 40],
			]) {
				terminal.resize(columns, rows);
				await terminal.waitForRender();
			}
			const added = Array.from({ length: 39 }, (_, i) => `LINE-${60 + i}`);
			ui.removeChild(editor);
			for (const line of added) ui.addChild(new Text(line, 1, 0));
			ui.addChild(editor);
			ui.requestRender();
			assert.deepEqual(await shown(terminal), [...LINES, ...added]);
			assert.match(terminal.getViewport().join("\n"), /^>$/m);
		} finally {
			ui.stop();
		}
	});

	it("does not wrap the unseen spaces at the end of a row into an empty one", async () => {
		const terminal = new PaneTerminal(100, 40);
		const { ui } = transcript(terminal);
		try {
			await terminal.waitForRender();
			terminal.resize(75, 40);
			await terminal.waitForRender();
			assert.ok(!terminal.getScrollBuffer().slice(0, 60).includes(""));
		} finally {
			ui.stop();
		}
	});

	it("asks again when the size changed before the answer, and paints once", async () => {
		const terminal = new HeldPaneTerminal(30, 6);
		const { ui } = transcript(terminal);
		try {
			await terminal.waitForRender();
			terminal.clearWrites();
			terminal.resize(60, 6);
			ui.renderNow();
			terminal.resize(45, 6);
			ui.renderNow();
			assert.equal(terminal.queries, 1);
			terminal.answer({ row: 5, column: 3 });
			await terminal.waitForRender();
			assert.equal(terminal.getWrites(), "");
			assert.equal(terminal.queries, 2);
			terminal.answer({ row: 5, column: 3 });
			await terminal.waitForRender();
			assert.equal(terminal.getWrites().split(FRAME_BEGIN).length - 1, 1);
		} finally {
			ui.stop();
		}
	});

	it("repaints the visible part when no answer comes", async () => {
		const terminal = new HeldPaneTerminal(30, 6);
		const { ui } = transcript(terminal);
		try {
			await terminal.waitForRender();
			terminal.resize(60, 6);
			ui.renderNow();
			terminal.answer(undefined);
			await terminal.waitForRender();
			assert.match(terminal.getViewport().join("\n"), /LINE-59/);
		} finally {
			ui.stop();
		}
	});

	it("ignores an answer after it stopped", async () => {
		const terminal = new HeldPaneTerminal(30, 6);
		const { ui } = transcript(terminal);
		await terminal.waitForRender();
		terminal.resize(60, 6);
		ui.renderNow();
		ui.stop();
		terminal.clearWrites();
		terminal.answer({ row: 5, column: 3 });
		await terminal.waitForRender();
		assert.equal(terminal.getWrites(), "");
	});

	it("asks only inside a multiplexer, and never in fullscreen", async () => {
		for (const create of [
			(terminal: HeldPaneTerminal) => new TUI(terminal, nonMuxOptions()),
			(terminal: HeldPaneTerminal) => new TuiAltScreen(terminal),
		]) {
			const terminal = new HeldPaneTerminal(30, 6);
			const ui = create(terminal);
			ui.addChild(new Text("text", 0, 0));
			ui.start();
			ui.renderNow();
			terminal.resize(60, 6);
			ui.renderNow();
			ui.stop();
			assert.equal(terminal.queries, 0);
		}
	});
});

describe("spaces at the end of a row", () => {
	it("go when nobody can see them", () => {
		assert.equal(withoutTrailingBlanks("text   "), "text");
		assert.equal(withoutTrailingBlanks("     "), "");
		assert.equal(withoutTrailingBlanks("\x1b[31mred\x1b[39m   \x1b[0m"), "\x1b[31mred\x1b[39m\x1b[0m");
		assert.equal(withoutTrailingBlanks("\x1b[38;5;44mcolour  \x1b[0m"), "\x1b[38;5;44mcolour\x1b[0m");
		assert.equal(withoutTrailingBlanks("\x1b[41mbox\x1b[49m  "), "\x1b[41mbox\x1b[49m");
	});

	it("stay where they paint something", () => {
		for (const row of [
			"\x1b[48;2;1;2;3m  \x1b[0m",
			"\x1b[41mbox  \x1b[49m",
			"\x1b[7m \x1b[27m",
			"\x1b[4mlink  \x1b[24m",
			"\x1b[9mgone  \x1b[29m",
			"\x1b]8;;https://example.com\x07link  ",
			"plain",
		])
			assert.equal(withoutTrailingBlanks(row), row);
	});
});

describe("a cursor in a row that wraps", () => {
	for (const [name, last, cursorColumn, columns, reported] of [
		["with the wrap still pending", "0123456789", 10, 5, { row: 5, column: 5 }],
		["on a wide character that wraps early", "aaaa한글", 4, 5, { row: 4, column: 1 }],
	] as const) {
		it(`finds the first row ${name}`, () => {
			const above = reported.row === 5 ? ["L00", "L01", "L02"] : ["L00", "L01"];
			const rows = [...above, last];
			const frame = { rows, cursorRow: above.length, cursorColumn, floor: 0 };
			assert.deepEqual(placeAfterResize(frame, reported, columns, 10, rows), { next: 0, screenRow: 0, left: 0 });
		});
	}

	it("is behind the text when the frame marks no cursor", async () => {
		const terminal = new HeldPaneTerminal(80, 12);
		const ui = new TUI(terminal, muxOptions());
		const content = new StaticComponent();
		content.lines = ["L00", "L01", "L02", `T${"x".repeat(70)}`];
		ui.addChild(content);
		ui.start();
		try {
			await terminal.waitForRender();
			content.lines = ["L00", "L01", "L02", "T"];
			terminal.resize(20, 12);
			ui.renderNow();
			terminal.answer({ row: 7, column: 12 });
			await terminal.waitForRender();
			assert.equal(terminal.getScrollBuffer().filter((row) => row === "L00").length, 1);
			assert.equal(terminal.getScrollBuffer().filter((row) => row === "L02").length, 1);
		} finally {
			ui.stop();
		}
	});
});
