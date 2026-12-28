import type { ScrollView } from "./components/scroll-view.ts";
import { getLineSources, type SourceDocument, type SourceLine } from "./selection-source.ts";
import { rangeAt, type SourceRanges } from "./source-ranges.ts";
import { getGraphemeCellRange, getGraphemeSegmenter, stripTerminalSequences, visibleWidth } from "./utils.ts";

export interface SelectionPoint {
	row: number;
	col: number;
	scrollView?: ScrollView;
	/** Whether this point lies between terminal cells rather than on a cell. */
	boundary?: boolean;
}

export interface SelectionRange {
	start: SelectionPoint;
	end: SelectionPoint;
}

export function selectionBounds(anchor?: SelectionPoint, focus?: SelectionPoint): SelectionRange | undefined {
	if (!anchor || !focus) return undefined;
	if (anchor.scrollView !== focus.scrollView) return undefined;
	const anchorBeforeFocus = anchor.row < focus.row || (anchor.row === focus.row && anchor.col < focus.col);
	if (anchor.row === focus.row && anchor.col === focus.col) {
		return undefined;
	}
	return anchorBeforeFocus ? { start: anchor, end: focus } : { start: focus, end: anchor };
}

export function selectionColumns(
	line: string,
	row: number,
	selection: SelectionRange,
	minColumn = 0,
	maxColumn = visibleWidth(line),
): { start: number; end: number } {
	const lineWidth = visibleWidth(line);
	let start = Math.max(0, minColumn);
	let end = Math.min(lineWidth, maxColumn);
	if (row === selection.start.row) {
		start = getGraphemeCellRange(line, selection.start.col)?.start ?? Math.min(selection.start.col, lineWidth);
	}
	if (row === selection.end.row) {
		end = selection.end.boundary
			? Math.min(selection.end.col, lineWidth)
			: (getGraphemeCellRange(line, selection.end.col)?.end ?? Math.min(selection.end.col + 1, lineWidth));
	}
	return { start: Math.max(minColumn, start), end: Math.min(maxColumn, end) };
}

type Mapping = readonly (SourceLine | null | undefined)[];

/** Resolve deferred Markdown or Text once per endpoint document, only on a layout change. */
function rangesFor(document: SourceDocument): (line: SourceLine) => SourceRanges | undefined {
	const plain = document.plainRanges?.();
	const resolved = document.resolveLines?.();
	return (line) => {
		if (line.sourceRow === undefined) return line.ranges;
		if (plain) return plain[line.sourceRow];
		const original = resolved?.[line.sourceRow];
		return original?.unavailable || original?.renderedFallback ? undefined : original?.ranges;
	};
}

function sourceOffset(
	text: string,
	line: SourceLine,
	ranges: SourceRanges,
	point: SelectionPoint,
	end: boolean,
): number | undefined {
	const cell = point.col - (end && point.boundary ? 1 : 0);
	let col = 0;
	let last: number | undefined;
	for (const { segment, index } of getGraphemeSegmenter().segment(stripTerminalSequences(text))) {
		const width = visibleWidth(segment);
		const offset = index - (line.columnOffset ?? 0);
		if (end) {
			if (col > cell) break;
			const range = rangeAt(ranges, offset + segment.length - 1);
			if (range) last = range.end;
		} else if (col + width > cell) {
			const range = rangeAt(ranges, offset);
			if (range) return range.start;
		}
		col += width;
	}
	return last;
}

/** A highlighted range may cross messages, but may never acquire, drop or reorder one. */
function documents(mapping: Mapping, bounds: SelectionRange): SourceDocument[] | undefined {
	const docs: SourceDocument[] = [];
	for (let row = bounds.start.row; row <= bounds.end.row; row++) {
		const line = mapping[row];
		if (line === null) continue;
		if (!line?.document.identity || line.unavailable || line.renderedFallback) return undefined;
		if (line.document !== docs.at(-1)) docs.push(line.document);
	}
	return docs;
}

function shift(before: SourceDocument, after: SourceDocument, first: boolean, last: boolean): number | undefined {
	const oldText = before.text;
	const newText = after.text;
	if (oldText === newText) return 0;
	const append = newText.startsWith(oldText);
	const prepend = newText.endsWith(oldText);
	if (append && !prepend && last) return 0;
	if (prepend && !append && first) return newText.length - oldText.length;
	return undefined;
}

/** Map a half-open UTF-16 source boundary back into terminal cells, excluding layout padding. */
function findCell(
	lines: readonly string[],
	mapping: Mapping,
	{ document, ranges }: { document: SourceDocument; ranges: ReturnType<typeof rangesFor> },
	target: number,
	end: boolean,
): SelectionPoint | undefined {
	let found: SelectionPoint | undefined;
	for (let row = 0; row < mapping.length; row++) {
		const line = mapping[row];
		if (line?.document !== document) continue;
		for (const span of ranges(line)?.spans ?? []) {
			const source = span.source;
			if (!source || target < source.start || target > source.end) continue;
			if (!span.linear && target !== (end ? source.end : source.start)) continue;
			let unit = end ? span.length : 0;
			if (span.linear) unit = target - source.start;
			if (end ? unit === 0 : unit === span.length) continue;
			const index = (line.columnOffset ?? 0) + span.offset + unit;
			const col = visibleWidth(stripTerminalSequences(lines[row]).slice(0, index));
			if (found) return undefined;
			found = { row, col, boundary: end };
		}
	}
	return found;
}

function sameRows(
	previous: readonly string[],
	next: readonly string[],
	before: Mapping | undefined,
	after: Mapping | undefined,
	selection: SelectionRange,
): boolean {
	if (selection.end.row >= Math.min(previous.length, next.length)) return false;
	for (let row = selection.start.row; row <= selection.end.row; row++) {
		const a = before?.[row];
		const b = after?.[row];
		if (a?.document !== b?.document || a?.sourceRow !== b?.sourceRow || a?.columnOffset !== b?.columnOffset)
			return false;
		if (previous[row] === next[row]) continue;
		// Screen-local selections include our inverse-video markers only on the previous frame.
		if (a || b || stripTerminalSequences(previous[row]) !== stripTerminalSequences(next[row])) return false;
	}
	return true;
}

/** Undefined means the original selection can no longer be identified, not an empty selection. */
export function reflowSelection(
	previous: readonly string[] | undefined,
	next: readonly string[] | undefined,
	selection: SelectionRange,
	resized: boolean,
): SelectionRange | undefined {
	if (!previous || !next) return undefined;
	if (previous === next && !resized) return selection;
	const before = getLineSources(previous);
	const after = getLineSources(next);
	if (!resized && sameRows(previous, next, before, after, selection)) return selection;
	if (!before || !after) return undefined;
	const oldDocs = documents(before, selection);
	if (!oldDocs?.length) return undefined;
	const ranges = new Map<SourceDocument, ReturnType<typeof rangesFor>>();
	function resolve(document: SourceDocument) {
		const get = ranges.get(document) ?? rangesFor(document);
		ranges.set(document, get);
		return get;
	}
	const edge = (point: SelectionPoint, end: boolean): SelectionPoint | undefined => {
		const line = before[point.row];
		if (!line) return undefined;
		const document = line.document;
		const replacement = after.find((candidate) => candidate?.document.identity === document.identity)?.document;
		if (!replacement) return undefined;
		const delta = shift(document, replacement, !end || oldDocs.length === 1, end || oldDocs.length === 1);
		if (delta === undefined) return undefined;
		const oldRanges = resolve(document)(line);
		if (!oldRanges) return undefined;
		const offset = sourceOffset(previous[point.row], line, oldRanges, point, end);
		if (offset === undefined) return undefined;
		return findCell(next, after, { document: replacement, ranges: resolve(replacement) }, offset + delta, end);
	};
	const start = edge(selection.start, false);
	const end = edge(selection.end, true);
	if (!start || !end || start.row > end.row || (start.row === end.row && start.col >= end.col)) return undefined;
	const scrollView = selection.start.scrollView;
	const current = { start: { ...start, scrollView }, end: { ...end, scrollView } };
	const newDocs = documents(after, current);
	if (newDocs?.length !== oldDocs.length) return undefined;
	for (const [index, doc] of oldDocs.entries()) {
		if (doc.identity !== newDocs[index].identity) return undefined;
		if (index > 0 && index < oldDocs.length - 1 && doc.text !== newDocs[index].text) return undefined;
	}
	return current;
}
