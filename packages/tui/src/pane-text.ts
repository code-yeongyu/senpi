import { execFile } from "node:child_process";
import { fstatSync, statSync } from "node:fs";
import { ANCHOR_CHARS, ANCHOR_SEARCH_ROWS, occurrences, type ResizePlacement, rowContent } from "./resize-placement.ts";

/** What a multiplexer says is in the pane: the end of its history, then the `height` rows of the screen. */
export interface PaneText {
	columns: number;
	height: number;
	rows: string[];
}

/** Where the screen of a painted frame began, in the text of the frame. */
export interface FrameMark {
	at: number;
	/** Text from there on, and the first row alone: a short frame can end in rows that show the width itself. */
	anchors: readonly string[];
	/** Characters from there to the end of the frame. */
	length: number;
}

const HISTORY_ROWS = 2_000;
const READ_TIMEOUT_MS = 250;
/** tmux resizes a pane at once, but tells its program up to 250 ms later. Frames written in between can be damaged. */
const SETTLED_MS = 500;

export interface TmuxPaneReaderDeps {
	env?: NodeJS.ProcessEnv;
	execTmux?: (args: readonly string[], callback: (error: Error | null, output: string) => void) => void;
	stdoutRdev?: () => number | bigint | undefined;
	ttyRdev?: (ttyPath: string) => number | bigint | undefined;
	fdStat?: (fd: number) => { isCharacterDevice(): boolean; rdev: number | bigint } | undefined;
	isStdoutTty?: () => boolean;
}

function readTtyFdRdev(
	fd: number,
	fdStat: (fd: number) => { isCharacterDevice(): boolean; rdev: number | bigint } | undefined,
): number | bigint | undefined {
	try {
		const stat = fdStat(fd);
		if (stat?.isCharacterDevice()) return stat.rdev;
	} catch {}
	return undefined;
}

function defaultFdStat(fd: number): { isCharacterDevice(): boolean; rdev: number | bigint } | undefined {
	try {
		return fstatSync(fd);
	} catch {
		return undefined;
	}
}

function resolveOwnTtyRdev(
	isStdoutTty: () => boolean,
	fdStat: (fd: number) => { isCharacterDevice(): boolean; rdev: number | bigint } | undefined,
): number | bigint | undefined {
	if (!isStdoutTty()) return undefined;
	// After ProcessTerminal's fd-1 guard redirects fd 1 to a log pipe, fd 1 is no longer a
	// character device (rdev === 0); fall back to fd 0 / fd 2 on the controlling tty.
	return readTtyFdRdev(1, fdStat) ?? readTtyFdRdev(0, fdStat) ?? readTtyFdRdev(2, fdStat);
}

function defaultTtyRdev(ttyPath: string): number | bigint | undefined {
	try {
		return statSync(ttyPath).rdev;
	} catch {
		return undefined;
	}
}

/** Reads the pane of tmux; undefined outside tmux, and latched off if TMUX_PANE's tty does not match stdout. */
export function tmuxPaneReader(deps: TmuxPaneReaderDeps = {}): (() => Promise<PaneText | undefined>) | undefined {
	const env = deps.env ?? process.env;
	const pane = env.TMUX_PANE;
	if (!pane || !/^%\d+$/.test(pane)) return undefined;
	const size = ["display-message", "-p", "-t", pane, "#{pane_width} #{pane_height} #{pane_tty}"];
	const args = [...size, ";", "capture-pane", "-p", "-S", `-${HISTORY_ROWS}`, "-t", pane];
	const execTmux =
		deps.execTmux ??
		((argv, cb) => {
			const options = { timeout: READ_TIMEOUT_MS, encoding: "utf8", maxBuffer: 1 << 26 } as const;
			execFile("tmux", [...argv], options, (error, output) => cb(error, output));
		});
	const isStdoutTty = deps.isStdoutTty ?? (() => Boolean(process.stdout.isTTY));
	const fdStat = deps.fdStat ?? defaultFdStat;
	const readOwnDev = deps.stdoutRdev ?? (() => resolveOwnTtyRdev(isStdoutTty, fdStat));
	const capturedOwnDev = readOwnDev();
	const stdoutRdev = () => capturedOwnDev ?? readOwnDev();
	const ttyRdev = deps.ttyRdev ?? defaultTtyRdev;
	let foreignPane = false;
	return () => {
		if (foreignPane) return Promise.resolve(undefined);
		return new Promise((resolve) => {
			execTmux(args, (error, output) => {
				const [header = "", ...rows] = output.slice(0, -1).split("\n");
				const match = /^(\d+) (\d+)(?: (.+))?$/.exec(header);
				if (error || !match || rows.length < Number(match[2])) return resolve(undefined);
				const paneTty = match[3]?.trim();
				const ownDev = stdoutRdev();
				if (ownDev !== undefined && paneTty) {
					const paneDev = ttyRdev(paneTty);
					if (paneDev === undefined || paneDev !== ownDev) {
						foreignPane = true;
						return resolve(undefined);
					}
				}
				resolve({ columns: Number(match[1]), height: Number(match[2]), rows });
			});
		});
	};
}

/** Adds the mark of the frame just painted and drops those that are not needed: one settled mark is enough. */
export function markFrame(marks: FrameMark[], rows: readonly string[], top: number, now: number): FrameMark[] {
	const contents = rows
		.slice(top)
		.map(rowContent)
		.filter((part) => part !== "");
	const text = contents.join("");
	const settled = marks.findLastIndex((mark) => now - mark.at >= SETTLED_MS);
	const kept = marks.slice(Math.max(0, settled));
	if (text === "") return kept;
	const anchors = [text.slice(0, ANCHOR_CHARS), contents[0].slice(0, ANCHOR_CHARS)];
	return [...kept, { at: now, anchors, length: text.length }];
}

interface RowText {
	text: string;
	/** Where each row with text starts, and the row. */
	starts: { offset: number; row: number }[];
}

function rowText(rows: readonly string[], from: number): RowText {
	const starts: RowText["starts"] = [];
	let text = "";
	for (let row = from; row < rows.length; row++) {
		const part = rowContent(rows[row]);
		if (part === "") continue;
		starts.push({ offset: text.length, row });
		text += part;
	}
	return { text, starts };
}

/**
 * Finds where the next frame continues from the text that is really in the pane (oh-my-openagent#18077): after the last
 * row that is there without a gap since the marked frame, or from the top of the screen.
 */
export function placeAfterPaneText(
	pane: PaneText,
	mark: FrameMark,
	next: readonly string[],
): ResizePlacement | undefined {
	const frame = rowText(next, Math.max(0, next.length - ANCHOR_SEARCH_ROWS));
	const shown = rowText(pane.rows, 0);
	let from: number | undefined;
	let best = { at: -1, length: 0 };
	for (const anchor of mark.anchors) {
		const places = occurrences(frame.text, anchor);
		// Text is added at the end, so among equal places the marked one still has at least as much text behind it.
		from = places.findLast((place) => place <= frame.text.length - mark.length) ?? places[0];
		if (from === undefined) continue;
		for (const at of occurrences(shown.text, anchor)) {
			let length = anchor.length;
			while (from + length < frame.text.length && shown.text[at + length] === frame.text[from + length]) length++;
			if (length >= best.length) best = { at, length };
		}
		if (best.at !== -1) break;
	}
	if (from === undefined) return undefined;

	const screenTop = pane.rows.length - pane.height;
	const place = (row: number, paneRow: number): ResizePlacement => ({
		next: row,
		screenRow: Math.min(pane.height - 1, Math.max(0, paneRow - screenTop)),
		left: 0,
	});
	if (best.at === -1) {
		// Nothing of it is there. What the screen shows moves up into the history, and the text follows.
		const row = frame.starts.findLast((start) => start.offset <= from)?.row ?? 0;
		return place(row, pane.rows.findLastIndex((shownRow) => shownRow.trim() !== "") + 1);
	}

	// Both wrap the text in their own way: only where a row begins in both, painting can start.
	const paneRows = new Map(shown.starts.map(({ offset, row }) => [offset, row]));
	const end = from + best.length;
	let found: ResizePlacement | undefined;
	for (const { offset, row } of frame.starts) {
		if (offset < from) continue;
		let paneRow = paneRows.get(best.at + offset - from);
		if (offset >= end) {
			const last = shown.starts.findLast((start) => start.offset < best.at + best.length);
			// The text goes on in the middle of a pane row: repeat from the last common beginning.
			const ends = last && rowContent(pane.rows[last.row]).length + last.offset === best.at + best.length;
			paneRow = ends ? last.row + 1 : undefined;
		}
		if (paneRow !== undefined) {
			let first = row;
			// Borders and empty rows above go with it.
			while (first > 0 && rowContent(next[first - 1]) === "") {
				if (offset < end) {
					if (paneRow <= screenTop || rowContent(pane.rows[paneRow - 1]) !== "") break;
					paneRow--;
				}
				first--;
			}
			found = place(first, paneRow);
			if (paneRow >= screenTop) return found;
		}
		if (offset >= end) break;
	}
	return found;
}
