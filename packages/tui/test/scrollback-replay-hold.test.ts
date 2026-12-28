import assert from "node:assert";
import { describe, it } from "node:test";
import { type Component, Container, publishStableRows, Text } from "../src/index.ts";
import { TUI } from "../src/tui.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

/**
 * Regression #2836: while a reply streams, content that re-lays out rows above the viewport (a streamed
 * table re-sizing its columns) made every frame replay the whole scrollback (ESC[3J + full rewrite), which
 * throws a user who scrolled up back to the top. With the hold on, such frames repaint only the viewport,
 * and the stale rows are corrected exactly once at the next key press.
 */
class CountingTerminal extends VirtualTerminal {
	scrollbackClears = 0;
	override write(data: string): void {
		this.scrollbackClears += data.split("\x1b[3J").length - 1;
		super.write(data);
	}
	private get emulator(): XtermLike {
		return Reflect.get(this, "xterm") as XtermLike;
	}
	scrollUp(lines: number): void {
		this.emulator.scrollLines(-lines);
	}
	topVisibleRow(): string {
		const buffer = this.emulator.buffer.active;
		return buffer.getLine(buffer.viewportY)?.translateToString(true) ?? "";
	}
	allRows(): string[] {
		const buffer = this.emulator.buffer.active;
		const rows: string[] = [];
		for (let row = 0; row < buffer.length; row++) rows.push(buffer.getLine(row)?.translateToString(true) ?? "");
		return rows;
	}
}

interface XtermLike {
	scrollLines(amount: number): void;
	buffer: {
		active: {
			viewportY: number;
			length: number;
			getLine(row: number): { translateToString(trim: boolean): string } | undefined;
		};
	};
}

/** A streamed table whose column width grows with each row, so every earlier row re-renders wider. */
function growingTable(rows: number): string {
	const lines = ["| name | value |"];
	for (let row = 0; row < rows; row++) lines.push(`| r${"x".repeat(row)} | v${row} |`);
	const width = Math.max(...lines.map((line) => line.length));
	return lines.map((line) => line.padEnd(width, ".")).join("\n");
}

function setup(muxDetector: () => boolean = () => false) {
	const terminal = new CountingTerminal(60, 12);
	const ui = new TUI(terminal, { muxDetector });
	const chat = new Container();
	for (let index = 0; index < 6; index++) chat.addChild(new Text(`earlier ${index}`, 0, 0));
	const live = new Text("", 0, 0);
	chat.addChild(live);
	ui.addChild(chat);
	ui.addChild(new Text("> editor", 0, 0));
	ui.start();
	ui.renderNow();
	const stream = (rows: number) => {
		live.setText(growingTable(rows));
		ui.renderNow();
	};
	return { terminal, ui, stream };
}

/** Settled rows published to the renderer (`publishStableRows`), as the coding-agent transcript does, above a live card. */
class SettledTranscript implements Component {
	settled: readonly string[] = Array.from({ length: 20 }, (_, index) => `settled ${index}`);
	readonly live = new Text("", 0, 0);
	render(width: number): string[] {
		const output = [...this.settled, ...this.live.render(width)];
		publishStableRows(output, this.settled, 0);
		return output;
	}
	invalidate(): void {}
}

/**
 * doriterm#3866: a streaming patch card taller than the viewport. Its header (scrolled off) counts the patch's lines over
 * a tail window of the last 8, each wrapped to 1-3 rows, so every new line shifts the window and changes its height.
 */
function setupStreamingCard() {
	const terminal = new CountingTerminal(60, 12);
	const ui = new TUI(terminal, { muxDetector: () => false });
	const transcript = new SettledTranscript();
	ui.addChild(transcript);
	ui.addChild(new Text("> editor", 0, 0));
	ui.start();
	ui.renderNow();
	const stream = (lines: number) => {
		const window: string[] = [];
		for (let line = Math.max(0, lines - 8); line < lines; line++) {
			window.push(`+ line ${line}`, ...Array.from({ length: line % 3 }, (_, part) => `  wrap ${line}.${part}`));
		}
		transcript.live.setText([`patch: ${lines} lines`, ...window].join("\n"));
		ui.renderNow();
	};
	return { terminal, ui, transcript, stream };
}

describe("scrollback replay hold during a streaming reply (#2836)", () => {
	it("streams a table that re-lays out rows above the viewport without any scrollback replay", async () => {
		const { terminal, ui, stream } = setup();
		ui.setScrollbackReplayHold(true);
		for (let rows = 1; rows <= 30; rows++) stream(rows);
		await terminal.flush();
		assert.strictEqual(terminal.scrollbackClears, 0);
		assert.ok((await terminal.flushAndGetViewport()).join("\n").includes("v29"));
		ui.stop();
	});

	it("keeps a scrolled-up reader on the same row while the table keeps streaming", async () => {
		const { terminal, ui, stream } = setup();
		ui.setScrollbackReplayHold(true);
		for (let rows = 1; rows <= 15; rows++) stream(rows);
		await terminal.flush();
		terminal.scrollUp(6);
		const watching = terminal.topVisibleRow();
		for (let rows = 16; rows <= 30; rows++) stream(rows);
		await terminal.flush();
		assert.strictEqual(terminal.topVisibleRow(), watching);
		ui.stop();
	});

	it("corrects the stale rows exactly once, at the next key press after the turn ends", async () => {
		const { terminal, ui, stream } = setup();
		ui.setScrollbackReplayHold(true);
		for (let rows = 1; rows <= 30; rows++) stream(rows);
		ui.setScrollbackReplayHold("until-input");
		ui.renderNow();
		await terminal.flush();
		assert.strictEqual(terminal.scrollbackClears, 0, "no replay at turn end");
		const finalWidthBefore = growingTable(30).split("\n")[0].length;
		const rowsBefore = terminal.allRows().filter((row) => row.startsWith("| r"));
		assert.strictEqual(rowsBefore.length, 30, "every streamed row reached the scrollback during the turn");
		const staleBefore = rowsBefore.filter((row) => row.trimEnd().length !== finalWidthBefore);
		assert.ok(staleBefore.length > 0, "rows that scrolled off kept their older width until the catch-up");

		terminal.sendInput("a");
		ui.renderNow();
		await terminal.flush();
		assert.strictEqual(terminal.scrollbackClears, 1, "one catch-up replay on the key press");
		// Every table row in the whole buffer (scrollback included) is at the final width: none is left stale.
		const finalWidth = growingTable(30).split("\n")[0].length;
		const tableRows = terminal.allRows().filter((row) => row.startsWith("| r"));
		assert.ok(tableRows.length >= 30, `all 30 rows present (found ${tableRows.length})`);
		assert.deepStrictEqual([...new Set(tableRows.map((row) => row.trimEnd().length))], [finalWidth]);

		terminal.sendInput("b");
		ui.renderNow();
		await terminal.flush();
		assert.strictEqual(terminal.scrollbackClears, 1, "no second replay");
		ui.stop();
	});

	// #3926: on Windows, ESC[3J makes ConPTY re-emit the whole buffer; fullRender already skips it there, and the
	// key-press catch-up replay must skip it too (platform contract).
	it("on win32 the key-press catch-up replay never clears the scrollback with ESC[3J", async () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		try {
			const { terminal, ui, stream } = setup();
			ui.setScrollbackReplayHold(true);
			for (let rows = 1; rows <= 30; rows++) stream(rows);
			ui.setScrollbackReplayHold("until-input");
			terminal.sendInput("a");
			ui.renderNow();
			await terminal.flush();
			assert.strictEqual(terminal.scrollbackClears, 0);
			assert.ok((await terminal.flushAndGetViewport()).join("\n").includes("v29"));
			ui.stop();
		} finally {
			if (platform) Object.defineProperty(process, "platform", platform);
		}
	});

	it("still replays immediately when idle (no hold), as before", async () => {
		const { terminal, ui, stream } = setup();
		for (let rows = 1; rows <= 30; rows++) stream(rows);
		await terminal.flush();
		assert.ok(terminal.scrollbackClears > 0);
		ui.stop();
	});

	it("leaves the multiplexer path unchanged: no scrollback replay with or without the hold", async () => {
		for (const hold of [false, true]) {
			const { terminal, ui, stream } = setup(() => true);
			if (hold) ui.setScrollbackReplayHold(true);
			for (let rows = 1; rows <= 30; rows++) stream(rows);
			await terminal.flush();
			assert.strictEqual(terminal.scrollbackClears, 0);
			ui.stop();
		}
	});

	it("does not catch up on terminal reports while the reader is still scrolled up (wheel, theme flip, replies)", async () => {
		const { terminal, ui, stream } = setup();
		ui.setScrollbackReplayHold(true);
		for (let rows = 1; rows <= 30; rows++) stream(rows);
		ui.setScrollbackReplayHold("until-input");
		await terminal.flush();
		terminal.scrollUp(6);
		const watching = terminal.topVisibleRow();

		for (const report of [
			"\x1b[<65;10;5M", // mouse wheel
			"\x1b[?997;1n", // OS theme flipped (color-scheme report)
			"\x1b[6;20;10t", // cell-size reply
			"\x1b]11;rgb:0000/0000/0000\x07", // late OSC color reply
		]) {
			terminal.sendInput(report);
			ui.renderNow();
		}
		await terminal.flush();

		assert.strictEqual(terminal.scrollbackClears, 0);
		assert.strictEqual(terminal.topVisibleRow(), watching);
		ui.stop();
	});

	it("after the turn, the next key releases the hold so later updates render normally again", async () => {
		const { terminal, ui, stream } = setup();
		ui.setScrollbackReplayHold(true);
		for (let rows = 1; rows <= 20; rows++) stream(rows);
		ui.setScrollbackReplayHold("until-input");
		stream(21);
		await terminal.flush();
		assert.strictEqual(terminal.scrollbackClears, 0, "still held after the turn, before any key");

		terminal.sendInput("a");
		ui.renderNow();
		const afterKey = terminal.scrollbackClears;
		assert.strictEqual(afterKey, 1, "the key catches up once");
		for (let rows = 22; rows <= 30; rows++) stream(rows);
		await terminal.flush();
		assert.ok(
			terminal.scrollbackClears > afterKey,
			"released: an idle update that re-lays out rows above replays again",
		);
		ui.stop();
	});

	it("keeps the hold across a stop()/start() handover in the middle of a turn (external editor, suspend)", async () => {
		const { terminal, ui, stream } = setup();
		ui.setScrollbackReplayHold(true);
		for (let rows = 1; rows <= 15; rows++) stream(rows);
		ui.stop();
		ui.start();
		ui.renderNow(true);
		await terminal.flush();
		const clearsAfterHandover = terminal.scrollbackClears;
		for (let rows = 16; rows <= 30; rows++) stream(rows);
		await terminal.flush();
		assert.strictEqual(terminal.scrollbackClears, clearsAfterHandover);
		ui.stop();
	});

	it("counts a legacy Alt+] or Alt+Shift+P key press as a key, not as a terminal report", async () => {
		for (const key of ["\x1b]", "\x1bP", "\x1b_"]) {
			const { terminal, ui, stream } = setup();
			ui.setScrollbackReplayHold(true);
			for (let rows = 1; rows <= 30; rows++) stream(rows);
			ui.setScrollbackReplayHold("until-input");
			terminal.sendInput(key);
			ui.renderNow();
			await terminal.flush();
			assert.strictEqual(terminal.scrollbackClears, 1, `catch-up on ${JSON.stringify(key)}`);
			ui.stop();
		}
	});

	// doriterm#3866: every key typed while a tall card streamed replayed the whole scrollback.
	it("does not replay for keys typed during the turn while only the streaming card below the settled rows is stale", async () => {
		const { terminal, ui, stream } = setupStreamingCard();
		ui.setScrollbackReplayHold(true);
		for (let lines = 1; lines <= 30; lines++) {
			stream(lines);
			if (lines % 3 === 0) terminal.sendInput("x");
		}
		await terminal.flush();
		assert.strictEqual(terminal.scrollbackClears, 0, "no replay while the card streams, whatever is typed");
		const headers = () =>
			terminal
				.allRows()
				.filter((row) => row.startsWith("patch:"))
				.map((row) => row.trimEnd());
		assert.notDeepStrictEqual(headers(), ["patch: 30 lines"], "the scrolled-off header is stale until the catch-up");

		ui.setScrollbackReplayHold("until-input");
		terminal.sendInput("a");
		ui.renderNow();
		await terminal.flush();
		assert.strictEqual(terminal.scrollbackClears, 1, "the first key after the turn catches up once");
		assert.deepStrictEqual(headers(), ["patch: 30 lines"]);
		assert.strictEqual(terminal.allRows().filter((row) => row.startsWith("settled ")).length, 20);
		ui.stop();
	});

	it("still catches up at the next key of the turn when rows the transcript had settled changed", async () => {
		const { terminal, ui, transcript, stream } = setupStreamingCard();
		ui.setScrollbackReplayHold(true);
		for (let lines = 1; lines <= 20; lines++) stream(lines);
		// Like Ctrl+O expanding a finished card above the viewport: a settled row gains a line.
		transcript.settled = transcript.settled.flatMap((row, index) =>
			index === 2 ? [row, "settled 2 detail"] : [row],
		);
		ui.renderNow();
		await terminal.flush();
		assert.strictEqual(terminal.scrollbackClears, 0, "held while nobody types");

		terminal.sendInput("x");
		ui.renderNow();
		await terminal.flush();
		assert.strictEqual(terminal.scrollbackClears, 1, "the key catches up the settled change");
		assert.ok(terminal.allRows().includes("settled 2 detail"));
		ui.stop();
	});
});
