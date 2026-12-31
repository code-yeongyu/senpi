import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ScreenPosition } from "../src/resize-placement.ts";
import { encodeKitty } from "../src/terminal-image.ts";
import { TUI } from "../src/tui.ts";
import { LoggingVirtualTerminal, muxOptions, SCREEN_CLEAR, StaticComponent } from "./mux-scrollback-harness.ts";

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const IMAGE_ROWS = 5;

/** A multiplexer pane that reports its cursor, and shows `IMAGE-n` where image n was drawn. */
class ImagePane extends LoggingVirtualTerminal {
	override write(data: string): void {
		super.write(
			data.replace(/\x1b_G([^;\x1b]*)(?:;[^\x1b]*)?\x1b\\/g, (_, controls: string) =>
				controls.includes("a=T") ? `\x1b7IMAGE-${/i=(\d+)/.exec(controls)?.[1]}\x1b8` : "",
			),
		);
	}

	async queryResizedCursor(): Promise<ScreenPosition> {
		await this.flush();
		const row = this.getViewport().findLastIndex((line) => line.startsWith(">")) + 1;
		return { row, column: this.getCursorPosition().x + 1 };
	}
}

function image(id: number): string[] {
	const line = encodeKitty(PIXEL, { columns: 10, rows: IMAGE_ROWS, imageId: id, moveCursor: false });
	return [line, ...Array<string>(IMAGE_ROWS - 1).fill("")];
}

/** Forty lines, an image after the fifth and one near the end, then an editor. */
function start(): { terminal: ImagePane; ui: TUI; content: StaticComponent; expected: string[] } {
	const terminal = new ImagePane(60, 24);
	const ui = new TUI(terminal, muxOptions());
	const content = new StaticComponent();
	const line = (index: number) => `LINE-${String(index).padStart(2, "0")}`;
	const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => line(from + index));
	content.lines = [...lines(0, 5), ...image(1), ...lines(5, 36), ...image(2), ...lines(36, 40)];
	content.lines.push("-----", "> \x1b_pi:c\x07", "footer");
	ui.addChild(content);
	ui.start();
	return {
		terminal,
		ui,
		content,
		expected: [...lines(0, 5), "IMAGE-1", ...lines(5, 36), "IMAGE-2", ...lines(36, 40)],
	};
}

async function assertOnce(terminal: ImagePane, expected: readonly string[], when: string): Promise<void> {
	await terminal.waitForRender();
	const shown = terminal
		.getScrollBuffer()
		.join("\n")
		.match(/(?:LINE|IMAGE)-\d+/g);
	assert.deepEqual(shown, expected, when);
	assert.equal(
		terminal.getViewport().findLast((row) => row !== ""),
		"footer",
		when,
	);
}

describe("a multiplexer pane with images in its transcript", () => {
	it("keeps every line and image once and in order through resizes", async () => {
		const { terminal, ui, expected } = start();
		try {
			await assertOnce(terminal, expected, "at the start");
			terminal.clearWrites();
			for (const [columns, rows] of [
				[60, 30],
				[60, 18],
				[45, 24],
				[80, 26],
				[60, 24],
			]) {
				terminal.resize(columns, rows);
				await assertOnce(terminal, expected, `at ${columns}x${rows}`);
			}
			assert.ok(!terminal.getWrites().includes(SCREEN_CLEAR));
			assert.ok(!terminal.getWrites().includes("LINE-00"), "the history must not be written again");
		} finally {
			ui.stop();
		}
	});

	it("repaints only the screen when the pane gets the focus back", async () => {
		const { terminal, ui, expected } = start();
		try {
			await assertOnce(terminal, expected, "at the start");
			terminal.clearWrites();
			terminal.sendInput("\x1b[O");
			terminal.sendInput("\x1b[I");
			await assertOnce(terminal, expected, "after the focus");
			assert.ok(terminal.getWrites().includes("IMAGE-2") || terminal.getWrites().includes("i=2"));
			assert.ok(!terminal.getWrites().includes("LINE-00"), "the history must not be written again");
		} finally {
			ui.stop();
		}
	});

	it("draws the rows a resize dropped although the size is back before the next frame", async () => {
		const { terminal, ui, expected } = start();
		try {
			await assertOnce(terminal, expected, "at the start");
			terminal.resize(60, 18);
			terminal.resize(60, 24);
			await assertOnce(terminal, expected, "after the resize and back");
		} finally {
			ui.stop();
		}
	});
});
