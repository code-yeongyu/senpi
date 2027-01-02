import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ScreenPosition } from "../src/resize-placement.ts";
import { TUI } from "../src/tui.ts";
import { LoggingVirtualTerminal, muxOptions, StaticComponent, withEnv } from "./mux-scrollback-harness.ts";

const ROW = (i: number) => "row-" + String(i).padStart(3, "0") + "-";
const rows = (n: number, color = "31") =>
	Array.from({ length: n }, (_, i) => "\x1b[" + color + "m" + ROW(i) + "\x1b[39m");

function countOccurrences(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

function assertEveryRowOnce(lines: readonly string[], expected: number): void {
	const joined = lines.join("\n");
	const missing: number[] = [];
	const repeated: number[] = [];
	for (let i = 0; i < expected; i++) {
		const count = countOccurrences(joined, ROW(i));
		if (count === 0) missing.push(i);
		else if (count !== 1) repeated.push(i);
	}
	assert.deepEqual(missing, [], "rows missing from scrollback: " + missing.slice(0, 8).join(","));
	assert.deepEqual(repeated, [], "rows repeated: " + repeated.slice(0, 8).join(","));
}

class PaneTerminal extends LoggingVirtualTerminal {
	async queryResizedCursor(): Promise<ScreenPosition | undefined> {
		await this.flush();
		const viewport = this.getViewport();
		const row = viewport.findLastIndex((line) => line.startsWith(">")) + 1;
		return { row: row > 0 ? row : Math.min(this.rows, viewport.length), column: this.getCursorPosition().x + 1 };
	}
}

function editor(width: number, statusLines = 0): string[] {
	const status = Array.from({ length: statusLines }, (_, i) => "status " + i);
	return ["─".repeat(width), "> \x1b_pi:c\x07", "─".repeat(width), ...status];
}

async function frameResize(
	terminal: LoggingVirtualTerminal,
	startHeight: number,
	height: number,
	addedRows: number,
	statusLines = 0,
): Promise<void> {
	const tui = new TUI(terminal, muxOptions());
	const component = new StaticComponent();
	component.lines = rows(40);
	const input = new StaticComponent();
	input.render = (width) => editor(width, statusLines);
	tui.addChild(component);
	tui.addChild(input);
	tui.start();
	try {
		await terminal.waitForRender();
		component.lines = rows(40 + addedRows);
		terminal.resize(terminal.columns, height);
		tui.requestRender();
		await terminal.waitForRender();
		await terminal.waitForRender();
		await terminal.waitForRender();
		assertEveryRowOnce(terminal.getScrollBuffer(), 40 + addedRows);
	} finally {
		tui.stop();
	}
}

describe("height change with new rows in the same frame (senpi#9898)", () => {
	for (const added of [0, 1, 3, 8]) {
		it("keeps every row once when a pane without placement shrinks 6 -> 4 with +" + added + " rows", async () => {
			await frameResize(new LoggingVirtualTerminal(40, 6), 6, 4, added);
		});
	}
	for (const added of [0, 1, 3, 8]) {
		it("keeps every row once when a pane with cursor placement changes 6 -> 4 with +" + added + " rows", async () => {
			await frameResize(new PaneTerminal(40, 6), 6, 4, added);
		});
		it("keeps every row once when a pane with cursor placement grows 6 -> 9 with +" + added + " rows", async () => {
			await frameResize(new PaneTerminal(40, 6), 6, 9, added);
		});
	}
	// A terminal that gets smaller cuts the rows under the cursor first and scrolls only for the rest.
	for (const statusLines of [1, 3, 5]) {
		for (const height of [11, 10, 8, 6]) {
			it(
				"keeps every row once above " + statusLines + " status lines when the pane shrinks 12 -> " + height,
				async () => {
					for (const added of [0, 1, 4]) {
						await frameResize(new LoggingVirtualTerminal(40, 12), 12, height, added, statusLines);
						await frameResize(new PaneTerminal(40, 12), 12, height, added, statusLines);
					}
				},
			);
		}
	}
	it("keeps every row once when one new row arrives in each frame after a shrink", async () => {
		const terminal = new LoggingVirtualTerminal(40, 6);
		const tui = new TUI(terminal, muxOptions());
		const component = new StaticComponent();
		component.lines = rows(40);
		const input = new StaticComponent();
		input.render = (width) => editor(width);
		tui.addChild(component);
		tui.addChild(input);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.resize(40, 4);
			tui.requestRender();
			await terminal.waitForRender();
			await terminal.waitForRender();
			for (let added = 1; added <= 8; added++) {
				component.lines = rows(40 + added);
				tui.requestRender();
				await terminal.waitForRender();
			}
			assertEveryRowOnce(terminal.getScrollBuffer(), 48);
		} finally {
			tui.stop();
		}
	});
});

describe("Termux multiplexer theme and height change (senpi#9898)", () => {
	it("repaints visible rows with the new color after theme and new height in one frame", async () => {
		const terminal = new LoggingVirtualTerminal(40, 6);
		const component = new StaticComponent();
		let green = false;
		component.render = () => {
			const color = green ? "\x1b[38;2;0;255;0m" : "\x1b[38;2;255;0;0m";
			return Array.from({ length: 40 }, (_, index) => color + ROW(index) + "\x1b[39m");
		};
		const input = new StaticComponent();
		input.render = (width) => editor(width);
		const tui = new TUI(terminal, muxOptions());
		tui.addChild(component);
		tui.addChild(input);
		await withEnv({ TERMUX_VERSION: "0.118.0" }, async () => {
			tui.start();
			try {
				await terminal.waitForRender();
				green = true;
				terminal.resize(40, 4);
				tui.requestThemeRepaint();
				await terminal.waitForRender();
				await terminal.waitForRender();
				const colors = terminal.getViewportCellForegrounds();
				const viewport = terminal.getViewport();
				const textRows = viewport.map((line, row) => ({ line, row })).filter(({ line }) => line.startsWith("row-"));
				assert.ok(textRows.length > 0, "a text row is visible");
				for (const { row } of textRows) {
					assert.deepEqual(colors[row], { rgb: true, color: 0x00ff00 }, "row " + row + " has the new color");
				}
			} finally {
				tui.stop();
			}
		});
	});
});
