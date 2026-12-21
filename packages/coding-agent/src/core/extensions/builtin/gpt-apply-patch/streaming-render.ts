import { Box, type Component, Container, Spacer, Text } from "@earendil-works/pi-tui";
import { getActiveTheme } from "../../../../modes/interactive/theme/theme.ts";
import { normalizeApplyPatchArguments } from "./params.ts";
import { renderPatchLine } from "./preview-format.ts";
import { StreamingPatchParser } from "./streaming-parser.ts";
import { extractPatchedPaths } from "./text.ts";
import type { ApplyPatchParams, ApplyPatchRenderState, ApplyPatchTheme, ParsedPatch } from "./types.ts";

// Tail-window the streaming body so a long patch never takes over the viewport: a sticky
// per-file header plus the last few lines of each file, with a "+N lines above" indicator.
const STREAMING_TAIL_LINES_PER_FILE = 12;
const NO_LINES: readonly string[] = [];

type AddHunk = Extract<ParsedPatch, { type: "add" }>;
type UpdateHunk = Extract<ParsedPatch, { type: "update" }>;
type HunkLines = { added: number; removed: number; total: number; tail: string[] };

function hunkOperation(hunk: ParsedPatch): string {
	if (hunk.type === "add") return "Added";
	if (hunk.type === "delete") return "Deleted";
	return hunk.movePath ? "Moved" : "Edited";
}

function hunkPath(hunk: ParsedPatch): string {
	return hunk.type === "update" && hunk.movePath ? `${hunk.filePath} → ${hunk.movePath}` : hunk.filePath;
}

/** The non-empty lines of an add hunk, counted once each: the parser only appends whole lines to its content. */
class AddedLineCount {
	readonly hunk: AddHunk;
	private scanned = 0;
	private lines = 0;

	constructor(hunk: AddHunk) {
		this.hunk = hunk;
	}

	read(): number {
		const { content } = this.hunk;
		let start = this.scanned;
		for (let newline = content.indexOf("\n", start); newline !== -1; newline = content.indexOf("\n", start)) {
			if (newline > start) this.lines++;
			start = newline + 1;
		}
		this.scanned = start;
		return this.lines + (start < content.length ? 1 : 0);
	}
}

function addedTail(content: string, limit: number): string[] {
	const tail: string[] = [];
	let end = content.length;
	while (tail.length < limit) {
		const newline = end === 0 ? -1 : content.lastIndexOf("\n", end - 1);
		if (end > newline + 1) tail.push(`  + ${content.slice(newline + 1, end)}`);
		if (newline === -1) break;
		end = newline;
	}
	return tail.reverse();
}

function updatedLines(hunk: UpdateHunk, limit: number): HunkLines {
	const groups = hunk.chunks.flatMap(
		(chunk) =>
			[
				["  @@ ", chunk.changeContexts],
				["  - ", chunk.oldLines],
				["  + ", chunk.newLines],
			] as const,
	);
	let total = 0;
	for (const [, lines] of groups) total += lines.length;
	let skip = Math.max(0, total - limit);
	const tail: string[] = [];
	for (const [prefix, lines] of groups) {
		if (skip >= lines.length) {
			skip -= lines.length;
			continue;
		}
		for (const line of lines.slice(skip)) tail.push(`${prefix}${line}`);
		skip = 0;
	}
	// addedCount/removedCount are tracked by prefix at parse time, so context lines are excluded
	// and a + line whose text equals a context line still counts as an addition.
	let added = 0;
	let removed = 0;
	for (const chunk of hunk.chunks) {
		added += chunk.addedCount;
		removed += chunk.removedCount;
	}
	return { added, removed, total, tail };
}

function hunkLines(hunk: ParsedPatch, countAdded: (hunk: AddHunk) => number): HunkLines {
	switch (hunk.type) {
		case "add": {
			const total = countAdded(hunk);
			return { added: total, removed: 0, total, tail: addedTail(hunk.content, STREAMING_TAIL_LINES_PER_FILE) };
		}
		case "delete":
			return { added: 0, removed: 0, total: 0, tail: [] };
		case "update":
			return updatedLines(hunk, STREAMING_TAIL_LINES_PER_FILE);
	}
}

// One bounded block per file: sticky header with net counts, then the last N diff lines
// with a "+N lines above" marker when the file outgrew the window.
function hunkBlock(hunk: ParsedPatch, countAdded: (hunk: AddHunk) => number): string[] {
	const { added, removed, total, tail } = hunkLines(hunk, countAdded);
	const counts = added + removed > 0 ? ` (+${added} -${removed})` : "";
	const header = `• ${hunkOperation(hunk)} ${hunkPath(hunk)}${counts}`;
	if (total <= STREAMING_TAIL_LINES_PER_FILE) return [header, ...tail];
	return [header, `  … (+${total - STREAMING_TAIL_LINES_PER_FILE} lines above)`, ...tail];
}

/** Body lines styled as diff lines; the in-flight, not-yet-newline-terminated last line renders dimmed. */
function styleLines(lines: readonly string[], theme: ApplyPatchTheme, dimLastLine: boolean): string {
	return lines
		.map((line, index) =>
			dimLastLine && index === lines.length - 1 ? theme.fg("toolDiffContext", line) : renderPatchLine(line, theme),
		)
		.join("\n");
}

function updateStreamingState(input: string, state: ApplyPatchRenderState): readonly ParsedPatch[] {
	if (!state.streamingParser || !input.startsWith(state.streamingInput ?? "")) {
		state.streamingParser = new StreamingPatchParser();
		state.streamingInput = "";
		state.streamingHunks = [];
		state.streamingError = undefined;
	}

	const previousInput = state.streamingInput ?? "";
	const delta = input.slice(previousInput.length);
	// A zero-length delta (same render pass re-run with no new text) must not re-parse or re-render.
	if (delta.length === 0) return state.streamingHunks ?? [];
	try {
		// Parse the delta, then render the parser's live hunk list rather than the deep clone
		// pushDelta returns; the per-delta structuredClone over every hunk is the O(n^2) cost.
		state.streamingParser.pushDelta(delta);
		state.streamingHunks = state.streamingParser.getLiveHunks?.() ?? state.streamingHunks;
		state.streamingInput = input;
		state.streamingError = undefined;
	} catch (error) {
		state.streamingError = error instanceof Error ? error.message : "Invalid patch stream";
	}
	return state.streamingHunks ?? [];
}

/**
 * The streaming patch box, kept across deltas so a delta styles, wraps and pads only the lines it changed. A hunk never
 * changes once the next one starts, so the finished hunks' blocks sit in one text that is styled and wrapped once; a
 * delta builds only the last hunk's block and the line in flight.
 */
class StreamingPatchBox extends Container {
	readonly theme: ApplyPatchTheme;
	private readonly titleText = new Text("", 0, 0);
	private readonly settledText = new Text("", 0, 0);
	private readonly liveText = new Text("", 0, 0);
	/** The active theme, title and finished lines the title and settled texts were styled from. */
	private styledTheme: ReturnType<typeof getActiveTheme>;
	private styledTitle?: string;
	private styledSettled?: readonly string[];
	private hunks?: readonly ParsedPatch[];
	private settledHunks = 0;
	private settledLines: readonly string[] = NO_LINES;
	/** A raw escape code in a finished line: one text would carry the style it leaves on into the lines after it. */
	private settledEscape = false;
	private addedLines?: AddedLineCount;

	constructor(theme: ApplyPatchTheme) {
		super();
		this.theme = theme;
		this.styledTheme = getActiveTheme();
		const box = new Box(1, 1, (text: string) => theme.bg("toolPendingBg", text));
		box.addChild(this.titleText);
		box.addChild(new Spacer(1));
		box.addChild(this.settledText);
		box.addChild(this.liveText);
		this.addChild(box);
	}

	showLines(title: string, lines: readonly string[]): this {
		this.hunks = undefined;
		this.show(title, NO_LINES, lines, false);
		return this;
	}

	showHunks(hunks: readonly ParsedPatch[], partialLine: string): this {
		if (hunks !== this.hunks) {
			this.hunks = hunks;
			this.settledHunks = 0;
			this.settledLines = NO_LINES;
			this.settledEscape = false;
		}
		const finished = hunks.slice(this.settledHunks, -1);
		if (finished.length > 0) {
			const blocks = finished.flatMap((hunk) => hunkBlock(hunk, (added) => new AddedLineCount(added).read()));
			this.settledLines = [...this.settledLines, ...blocks];
			this.settledEscape ||= blocks.some((line) => line.includes("\x1b"));
			this.settledHunks = hunks.length - 1;
		}
		const live = hunkBlock(hunks[hunks.length - 1], (hunk) => this.countAdded(hunk));
		const partial = partialLine.trim();
		if (partial.length > 0) live.push(`  ${partial}`);
		if (this.settledEscape)
			this.show("Applying patch", NO_LINES, [...this.settledLines, ...live], partial.length > 0);
		else this.show("Applying patch", this.settledLines, live, partial.length > 0);
		return this;
	}

	private countAdded(hunk: AddHunk): number {
		if (this.addedLines?.hunk !== hunk) this.addedLines = new AddedLineCount(hunk);
		return this.addedLines.read();
	}

	private show(title: string, settled: readonly string[], live: readonly string[], dimLastLine: boolean): void {
		const activeTheme = getActiveTheme();
		const restyle = activeTheme !== this.styledTheme;
		this.styledTheme = activeTheme;
		if (restyle || title !== this.styledTitle) {
			this.styledTitle = title;
			this.titleText.setText(this.theme.fg("toolTitle", this.theme.bold(title)));
		}
		if (restyle || settled !== this.styledSettled) {
			this.styledSettled = settled;
			this.settledText.setText(styleLines(settled, this.theme, false));
		}
		this.liveText.setText(styleLines(live, this.theme, dimLastLine));
	}
}

export function renderStreamingPatchCall(
	args: ApplyPatchParams,
	theme: ApplyPatchTheme,
	state: ApplyPatchRenderState,
	lastComponent?: Component,
): Component | undefined {
	const input = normalizeApplyPatchArguments(args).input;
	if (!input) return undefined;
	const hunks = updateStreamingState(input, state);
	// The box the last delta returned keeps the styled, wrapped and padded rows this delta leaves unchanged.
	const box = (): StreamingPatchBox =>
		lastComponent instanceof StreamingPatchBox && lastComponent.theme === theme
			? lastComponent
			: new StreamingPatchBox(theme);
	if (state.streamingError) return box().showLines("Invalid patch stream", state.streamingError.split("\n"));
	if (hunks.length > 0) return box().showHunks(hunks, state.streamingParser?.getPartialLine?.() ?? "");
	const paths = extractPatchedPaths(input);
	return paths.length === 0
		? undefined
		: box().showLines(
				"Applying patch",
				paths.map((filePath) => `• ${filePath}`),
			);
}
