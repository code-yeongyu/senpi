import { getGraphemeSegmenter, graphemeWidth, stripTerminalSequences, visibleWidth } from "./utils.ts";

/** A screen cell as the terminal reports it, counted from one. */
export interface ScreenPosition {
	row: number;
	column: number;
}

/** The last frame as it was written, before the resize. */
export interface PaintedFrame {
	rows: readonly string[];
	cursorRow: number;
	cursorColumn: number;
	/** Rows before this one belong to the terminal's history and are not painted again. */
	floor: number;
}

export interface ResizePlacement {
	/** The first row of the new frame to paint, and the screen row (from zero) it goes to. */
	next: number;
	screenRow: number;
	/** How many rows of the last frame are left to the terminal: every one before this index. */
	left: number;
}

/**
 * How many screen rows a written row takes once the terminal has wrapped it at `columns`: all of it, or up to and with
 * the character at `cell`. A wide character that does not fit goes to the next row whole.
 */
function wrappedHeight(row: string, columns: number, cell = Number.POSITIVE_INFINITY): number {
	const width = visibleWidth(row);
	if (width <= columns) return 1;
	const text = stripTerminalSequences(row);
	if (text.length === width) return Math.ceil(Math.min(width, cell + 1) / columns);
	let height = 1;
	let used = 0;
	let passed = 0;
	for (const { segment } of getGraphemeSegmenter().segment(text)) {
		if (passed > cell) break;
		const cells = graphemeWidth(segment);
		if (used + cells > columns) {
			height++;
			used = 0;
		}
		used += cells;
		passed += cells;
	}
	return height;
}

/** What stays the same in a row when it is laid out for another width: no spaces, no borders or rules. */
export const rowContent = (row: string): string => stripTerminalSequences(row).replace(/[\s\u2500-\u259f]+/gu, "");

/** Enough text to tell a place in the transcript, short enough to end before a part that differs. */
export const ANCHOR_CHARS = 48;
export const ANCHOR_SEARCH_ROWS = 4_000;

export function occurrences(text: string, part: string): number[] {
	const found: number[] = [];
	for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + 1)) found.push(at);
	return found;
}

/** A cursor past the row's text, or in the last cell with a wrap pending, is clamped rather than wrapped. */
function wrapsBeforeCursor({ rows, cursorRow, cursorColumn }: PaintedFrame, columns: number): number {
	return wrappedHeight(rows[cursorRow] ?? "", columns, cursorColumn) - 1;
}

/**
 * Finds where the next frame continues after a resize (oh-my-openagent#18077, senpi#9137).
 *
 * Terminals differ in what a resize does to the rows: one pulls rows back out of its history when it grows, another
 * keeps them there and adds empty rows below, and all of them wrap the rows themselves. The reported cursor tells which
 * rows of the last frame are still on the screen. Everything above the returned place is on the screen or in the history
 * already and stays untouched, so nothing is repeated and nothing is lost.
 */
export function placeAfterResize(
	frame: PaintedFrame,
	reported: ScreenPosition,
	columns: number,
	height: number,
	next: readonly string[],
): ResizePlacement | undefined {
	const { rows, cursorRow, floor } = frame;
	// A frame shorter than the screen can leave the cursor on an empty row below its text.
	const heightOf = (row: number) => wrappedHeight(rows[row] ?? "", columns);
	const above = reported.row - 1 - wrapsBeforeCursor(frame, columns);

	let left = cursorRow;
	let counted = 0;
	while (left > floor && counted < above) counted += heightOf(--left);
	let screenRow = above - counted;
	if (screenRow < 0) {
		// The top row is cut: its beginning is in the history, so its rest stays where it is.
		screenRow += heightOf(left++);
	}

	const searchFrom = Math.max(0, next.length - ANCHOR_SEARCH_ROWS);
	const nextStarts = new Map<number, number>();
	const nextEnds = new Map<number, number>();
	let nextText = "";
	for (let i = searchFrom; i < next.length; i++) {
		const text = rowContent(next[i]);
		if (text === "") continue;
		nextStarts.set(nextText.length, i);
		nextText += text;
		nextEnds.set(nextText.length, i + 1);
	}
	const rowSearchFrom = Math.max(0, rows.length - ANCHOR_SEARCH_ROWS);
	const prevContents = rows.map(rowContent);
	const contents = prevContents.slice(left);
	const findWindowInsertion = (boundary: number, targetRow: number): number | undefined => {
		const targetOffset = next.slice(0, targetRow).map(rowContent).join("").length;
		const windowStart = Math.max(0, boundary - Math.max(height, 16));
		for (let anchorRow = windowStart; anchorRow < boundary; anchorRow++) {
			const anchor = prevContents[anchorRow];
			if (anchor.length < 4) continue;
			const oldTailParts = prevContents.slice(anchorRow, boundary);
			const oldTail = oldTailParts.join("");
			const restAfterBoundary = prevContents.slice(boundary).join("");
			const priorCount = occurrences(prevContents.slice(rowSearchFrom, anchorRow).join(""), anchor).length;
			const following = occurrences(oldTail + restAfterBoundary, anchor).length;
			const nextOccs = occurrences(nextText, anchor);
			const matchIndex = nextOccs.length - following;
			if (matchIndex < priorCount) continue;
			const startInNext = nextOccs[matchIndex];
			if (startInNext === undefined) continue;
			let matched = 0;
			const limit = Math.min(oldTail.length, nextText.length - startInNext);
			while (matched < limit && oldTail[matched] === nextText[startInNext + matched]) matched++;
			if (matched === oldTail.length) return undefined;
			let consumed = 0;
			let divergePart = "";
			for (const part of oldTailParts) {
				if (consumed + part.length > matched) {
					divergePart = part.slice(matched - consumed);
					break;
				}
				consumed += part.length;
			}
			if (divergePart.length < 4) return undefined;
			const divergeOffset = startInNext + matched;
			if (!nextStarts.has(divergeOffset)) return undefined;
			const shifted = nextText.indexOf(divergePart, divergeOffset);
			if (shifted <= divergeOffset || shifted > targetOffset || !nextStarts.has(shifted)) return undefined;
			return nextStarts.get(divergeOffset);
		}
		return undefined;
	};
	const keptEndBefore = (boundary: number, targetRow?: number, maxSkip = Math.max(height, 16)): number | undefined => {
		const tail = prevContents.slice(boundary).join("");
		let checked = 0;
		for (let kept = boundary - 1; kept >= 0 && checked < maxSkip; kept--) {
			const rowText = prevContents[kept];
			if (rowText === "") continue;
			checked++;
			// Extend short wrapped tails backward so a fragment (e.g. "ords") cannot match a later line.
			let text = rowText;
			let spanStart = kept;
			while (text.length < 16 && spanStart > 0) {
				const prevPart = prevContents[--spanStart];
				if (prevPart === "") continue;
				const combined = prevPart + text;
				if (combined.length > ANCHOR_CHARS && text.length > 0) break;
				text = combined;
			}
			const priorCount = occurrences(prevContents.slice(rowSearchFrom, spanStart).join(""), text).length;
			const following = occurrences(text + prevContents.slice(kept + 1, boundary).join("") + tail, text).length;
			const nextOccs = occurrences(nextText, text);
			const matchIndex = nextOccs.length - following;
			// A disappeared footer line (e.g. Working tip) must never match an earlier banner copy (senpi#10046).
			if (matchIndex < priorCount) continue;
			const at = nextOccs[matchIndex];
			if (at === undefined) continue;
			const endOffset = at + text.length;
			let target = nextEnds.get(endOffset);
			if (target === undefined) {
				for (const [startOffset, rowIndex] of nextStarts) {
					if (startOffset < endOffset) target = rowIndex + 1;
					else break;
				}
			}
			if (target === undefined) continue;
			for (let empty = kept + 1; empty < boundary && rowContent(next[target] ?? "x") === ""; empty++) target++;

			return target;
		}
		return undefined;
	};
	for (let i = 0, rest = contents.join(""); i < contents.length; rest = rest.slice(contents[i++].length)) {
		if (contents[i] === "") continue;
		const beforeOwn = prevContents.slice(rowSearchFrom, left + i).join("");
		// The longer text tells repeated rows apart, but near the end it can run into rows that show the width itself.
		for (const anchor of [rest.slice(0, ANCHOR_CHARS), contents[i]]) {
			// The tail is short, so a repeated text is told apart by how often it still follows.
			const following = occurrences(rest, anchor).length;
			const priorCount = occurrences(beforeOwn, anchor).length;
			const nextOccs = occurrences(nextText, anchor);
			const matchIndex = nextOccs.length - following;
			// A text gone from the tail must not match an earlier copy in the banner (senpi#10046).
			if (matchIndex < priorCount) continue;
			let target = nextStarts.get(nextOccs[matchIndex] ?? -1);
			if (target === undefined) continue;
			let own = left + i;
			// Borders and empty rows above the anchor go with it.
			while (own > left && target > 0 && contents[own - left - 1] === "" && rowContent(next[target - 1]) === "") {
				own--;
				target--;
			}
			const keptEnd = keptEndBefore(own, target);
			if (keptEnd !== undefined && keptEnd < target) target = keptEnd;
			const inserted = findWindowInsertion(own, target);
			if (inserted !== undefined && inserted < target) target = inserted;
			for (let row = left; row < own; row++) screenRow += heightOf(row);
			return screenRow < height ? { next: target, screenRow, left: own } : undefined;
		}
	}
	// Nothing left on the screen can be recognised: go on after the last row that was left to the terminal.
	let fallbackTarget = keptEndBefore(left);
	if (fallbackTarget !== undefined) {
		const inserted = findWindowInsertion(left, fallbackTarget);
		if (inserted !== undefined && inserted < fallbackTarget) fallbackTarget = inserted;
	}
	if (fallbackTarget !== undefined && fallbackTarget < next.length && screenRow < height) {
		return { next: fallbackTarget, screenRow, left };
	}
	return undefined;
}

/** Whether spaces written after `text` are visible: on a background, inverted, underlined, struck through or linked. */
function paintsSpaces(text: string): boolean {
	const link = text.lastIndexOf("\x1b]8;");
	if (link !== -1 && !/^\x1b\]8;[^;]*;(?:\x07|\x1b\\)/.test(text.slice(link, link + 80))) return true;
	const on = new Set<string>();
	for (const [, parameters] of text.matchAll(/\x1b\[([\d;:]*)m/g)) {
		const codes = parameters.split(";");
		for (let i = 0; i < codes.length; i++) {
			const code = codes[i] === "" ? 0 : Number.parseInt(codes[i], 10);
			if (code === 0) on.clear();
			else if (code === 4) {
				if (codes[i] === "4:0") on.delete("underline");
				else on.add("underline");
			} else if (code === 21) on.add("underline");
			else if (code === 24) on.delete("underline");
			else if (code === 7) on.add("inverse");
			else if (code === 27) on.delete("inverse");
			else if (code === 9) on.add("strike");
			else if (code === 29) on.delete("strike");
			else if (code === 53) on.add("overline");
			else if (code === 55) on.delete("overline");
			else if ((code >= 40 && code <= 48) || (code >= 100 && code <= 107)) on.add("background");
			else if (code === 49) on.delete("background");
			// The parts of an extended colour are not codes of their own.
			if ((code === 38 || code === 48 || code === 58) && !codes[i].includes(":"))
				i += codes[i + 1] === "5" ? 2 : codes[i + 1] === "2" ? 4 : 0;
		}
	}
	return on.size > 0;
}

/**
 * Drops spaces at the end of a row that nobody can see. A terminal that gets narrower wraps them into an empty row of
 * their own; the row is cleared before it is written, so they do nothing else.
 */
export function withoutTrailingBlanks(row: string): string {
	let end = row.length;
	let sequences = "";
	let trimmed = false;
	while (end > 0) {
		const last = row.charCodeAt(end - 1);
		if (last === 0x20) {
			let start = end - 1;
			while (start > 0 && row.charCodeAt(start - 1) === 0x20) start--;
			if (paintsSpaces(row.slice(0, start))) break;
			end = start;
			trimmed = true;
			continue;
		}
		if (last !== 0x6d) break;
		const start = row.lastIndexOf("\x1b[", end - 1);
		if (start === -1 || !/^\x1b\[[\d;:]*m$/.test(row.slice(start, end))) break;
		sequences = row.slice(start, end) + sequences;
		end = start;
	}
	return trimmed ? row.slice(0, end) + sequences : row;
}
