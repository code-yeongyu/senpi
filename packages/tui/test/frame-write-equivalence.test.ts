import assert from "node:assert";
import { describe, it } from "node:test";
import type { IBufferCell, Terminal as XtermTerminalType } from "@xterm/headless";
import xterm from "@xterm/headless";
import {
	type Component,
	CURSOR_MARKER,
	ScrollView,
	TuiAltScreen,
	TuiMainScreen,
	truncateToWidth,
	VStack,
	visibleWidth,
} from "../src/index.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

// Contract: the renderer may leave out bytes only when the terminal ends up the same. After every frame each visible
// row must equal a from-scratch paint of the row the renderer committed for it (every cell's text, width, colors,
// attributes and hyperlink), the cursor must sit on the cursor marker, and a frame that changes nothing writes
// nothing, because terminals present every synchronized update even when it is empty.

type Mode = "regular" | "fullscreen";
type Size = { at: number; cols: number; rows: number };

class RecordingTerminal extends VirtualTerminal {
	writes: string[] = [];
	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}
	get emulator(): XtermTerminalType {
		return Reflect.get(this, "xterm");
	}
}

class Frame implements Component {
	lines: string[] = [];
	render(): string[] {
		return [...this.lines];
	}
	invalidate(): void {}
}

function linkOf(term: XtermTerminalType, cell: IBufferCell): string {
	const id: unknown = Reflect.get(Reflect.get(cell, "extended") ?? {}, "urlId");
	if (typeof id !== "number" || id === 0) return "";
	return JSON.stringify(Reflect.get(Reflect.get(term, "_core"), "_oscLinkService").getLinkData(id));
}

function rowKey(term: XtermTerminalType, y: number): string {
	const buffer = term.buffer.active;
	const line = buffer.getLine(y);
	const cell = buffer.getNullCell();
	let key = "";
	for (let x = 0; x < term.cols; x++) {
		const c = line?.getCell(x, cell);
		if (!c) return `${key}<missing cell ${x}>`;
		const flags = [c.isBold(), c.isItalic(), c.isUnderline(), c.isInverse(), c.isDim(), c.isStrikethrough()];
		key += `${c.getChars()}|${c.getWidth()}|${c.getFgColorMode()}:${c.getFgColor()}|${c.getBgColorMode()}:${c.getBgColor()}|${flags.join("")}|${linkOf(term, c)};`;
	}
	return key;
}

async function paintFromScratch(rows: readonly string[], cols: number): Promise<XtermTerminalType> {
	const term = new xterm.Terminal({ cols, rows: rows.length, allowProposedApi: true });
	const bytes = rows.map((row, index) => `\x1b[${index + 1};1H\x1b[0m${row}`).join("");
	await new Promise<void>((resolve) => term.write(`\x1b[?7l${bytes}`, resolve));
	return term;
}

const blue = (text: string) => `\x1b[38;2;97;175;239m${text}\x1b[39m`;
const codeBg = (text: string) => `\x1b[48;2;40;44;52m${text}\x1b[49m`;
const WORDS = ["stream", "bold", "漢字", "🙂", "한글", "wide", "ｆｕｌｌ", "e\u0301", "text", "row"];
const FAKE_CURSOR = "\x1b[7m \x1b[27m";

interface Step {
	cols: number;
	rows: number;
	lines: string[];
	cursorCol: number;
	stale: boolean;
}

function scenario(mode: Mode, sizes: readonly Size[]): Step[] {
	const steps: Step[] = [];
	let words = 0;
	let tail = 0;
	let cursorCol = 0;
	let { cols, rows } = sizes[0];
	for (let s = 0; s < 140; s++) {
		for (const size of sizes) if (size.at === s) ({ cols, rows } = size);
		const previous = steps.at(-1);
		if (s % 11 === 4 && previous && previous.cols === cols && previous.rows === rows) {
			steps.push(previous);
			continue;
		}
		if (s % 13 === 6) cursorCol = (cursorCol + 3) % 10;
		else if (s % 17 === 9) tail = (tail + 1) % 3;
		else words += 1 + (s % 3);
		const streamed = Array.from({ length: words }, (_, w) =>
			w % 4 === 1 ? `\x1b[1m${WORDS[w % 10]}\x1b[22m` : WORDS[w % 10],
		);
		const paragraph: string[] = [];
		for (let w = 0; w < streamed.length; w += 8)
			paragraph.push(truncateToWidth(streamed.slice(w, w + 8).join(" "), cols));
		const prompt = " ❯ prompt with a full-width background";
		const typed = "abcdefghij";
		steps.push({
			cols,
			rows,
			cursorCol,
			stale: mode === "regular" && s % 19 === 7,
			lines: [
				`\x1b[48;2;52;61;70m${prompt}${" ".repeat(cols - visibleWidth(prompt))}\x1b[49m`,
				"漢".repeat(cols / 2),
				`\x1b]8;;https://example.com/dangling\x07link left open ${s >> 5}`,
				`\x1b[1;48;5;24mstyle left open ${s >> 4}`,
				...paragraph,
				codeBg(`const answer = ${s % 5}; // 한국어`),
				"",
				blue(`${"⠋⠙⠹⠸"[s % 4]} Working… (${s >> 3}s)`),
				"",
				`\x1b[2m${"─".repeat(cols)}\x1b[22m`,
				`❯ ${typed.slice(0, cursorCol)}${CURSOR_MARKER}${FAKE_CURSOR}${typed.slice(cursorCol)}`,
				`\x1b[2m${"─".repeat(cols)}\x1b[22m`,
				...Array.from({ length: tail }, (_, t) => codeBg(`tail ${t}`)),
			],
		});
	}
	return steps;
}

async function assertRows(
	term: XtermTerminalType,
	top: number,
	visible: readonly string[],
	where: string,
): Promise<void> {
	const reference = await paintFromScratch(visible, term.cols);
	for (let row = 0; row < visible.length; row++) {
		assert.strictEqual(
			rowKey(term, top + row),
			rowKey(reference, row),
			`${where}: screen row ${row} differs from a from-scratch paint of the committed row`,
		);
	}
}

async function assertFrames(mode: Mode, sizes: readonly Size[]): Promise<void> {
	const terminal = new RecordingTerminal(sizes[0].cols, sizes[0].rows);
	const tui =
		mode === "regular"
			? new TuiMainScreen(terminal, false)
			: new TuiAltScreen(terminal, false, undefined, { mouse: false });
	const frame = new Frame();
	tui.addChild(frame);
	tui.start();
	let previous: Step | undefined;
	let unchangedFrames = 0;
	try {
		for (const [index, step] of scenario(mode, sizes).entries()) {
			const where = `${mode} ${step.cols}x${step.rows} step ${index}`;
			if (terminal.columns !== step.cols || terminal.rows !== step.rows) terminal.resize(step.cols, step.rows);
			if (step.stale) terminal.emulator.write("\x1b[1;31m");
			terminal.writes = [];
			frame.lines = step.lines;
			tui.renderNow();
			await terminal.flush();
			if (previous === step) {
				unchangedFrames++;
				assert.deepStrictEqual(terminal.writes, [], `${where}: a frame that changes nothing writes nothing`);
			}
			previous = step;

			const term = terminal.emulator;
			const top = mode === "regular" ? (Reflect.get(tui, "previousViewportTop") as number) : 0;
			assert.strictEqual(term.buffer.active.baseY, top, `${where}: terminal viewport matches the renderer's`);
			const committed: string[] = Reflect.get(tui, mode === "regular" ? "previousLines" : "previousScreen");
			const visible = Array.from({ length: step.rows }, (_, row) => committed[top + row] ?? "");
			await assertRows(term, top, visible, where);
			const cursorRow = visible.findIndex((row) => row.includes(FAKE_CURSOR));
			assert.deepStrictEqual(
				{ x: term.buffer.active.cursorX, y: term.buffer.active.cursorY },
				{ x: 2 + step.cursorCol, y: cursorRow },
				`${where}: cursor sits on the marker`,
			);
		}
	} finally {
		tui.stop();
	}
	assert.ok(unchangedFrames > 0, "the scenario renders frames that change nothing");
}

describe("frame writes leave the terminal as a from-scratch paint would", () => {
	for (const mode of ["regular", "fullscreen"] as const) {
		it(`${mode}: 80x24, resized to 120x40 and back mid-stream`, async () => {
			await assertFrames(mode, [
				{ at: 0, cols: 80, rows: 24 },
				{ at: 70, cols: 120, rows: 40 },
				{ at: 110, cols: 80, rows: 24 },
			]);
		});

		it(`${mode}: 120x40 with a height-only resize`, async () => {
			await assertFrames(mode, [
				{ at: 0, cols: 120, rows: 40 },
				{ at: 90, cols: 120, rows: 30 },
			]);
		});
	}
});

describe("fullscreen scrolling", () => {
	const rows = 20;
	const transcriptLine = (index: number) =>
		[
			`${index} 漢字 한글 🙂 ${"wide ".repeat(index % 9)}`,
			codeBg(`${index} code`.padEnd(60)),
			"",
			`\x1b]8;;https://example.com/${index}\x07link ${index} left open`,
			`\x1b[1;48;5;24m${index} style left open`,
		][index % 5] ?? "";

	for (const scrollbar of ["hidden", "always"] as const) {
		it(`has the terminal move the rows it shows (scrollbar ${scrollbar})`, async () => {
			const terminal = new RecordingTerminal(60, rows);
			const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
			const transcript = new Frame();
			const dock = new Frame();
			transcript.lines = Array.from({ length: 200 }, (_, index) => transcriptLine(index));
			dock.lines = ["─".repeat(60), "❯ prompt"];
			const view = new ScrollView(transcript, { follow: "end", primary: true, scrollbar });
			tui.setLayoutRoot(new VStack([{ component: view, basis: 0, grow: 1, minSize: 1 }, dock]));
			tui.start();
			try {
				const moves = [-1, -1, -3, 1, 2, -17, 17, -18, 18, -60, 5, 0, -1, 400, 1, -400, -1, 1];
				for (const [step, lines] of moves.entries()) {
					// Content that changes while it scrolls: a streamed row, a new row, and the dock.
					if (step % 4 === 1) transcript.lines[199] = `streamed ${step}`;
					if (step % 5 === 2) transcript.lines.push(transcriptLine(200 + step));
					if (step % 6 === 3) dock.lines = ["─".repeat(60), `❯ prompt ${step}`];
					// A color left behind by another writer must not fill the rows the terminal uncovers.
					if (step === 1) terminal.emulator.write("\x1b[44m");
					terminal.writes = [];
					view.scrollBy(lines);
					tui.renderNow();
					await terminal.flush();
					await assertRows(terminal.emulator, 0, Reflect.get(tui, "previousScreen"), `step ${step} by ${lines}`);
					if (step === 0) {
						assert.ok(
							terminal.writes.join("").includes("\x1b[1;18r\x1b[1;1H\x1b[1L\x1b[r"),
							"the terminal moves the rows",
						);
					}
				}
			} finally {
				tui.stop();
			}
		});
	}
});
