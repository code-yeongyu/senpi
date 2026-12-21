import { type Component, nextRenderRevision } from "../tui.ts";
import { deferSourceMapping, type SourceDocument } from "../selection-source.ts";
import { emptyRanges, linearRanges, type SourceRanges } from "../source-ranges.ts";
import {
	applyBackgroundToLine,
	flattenLines,
	splitLinesWithAnsi,
	stripTerminalSequences,
	visibleWidth,
	wrapTextWithAnsi,
} from "../utils.ts";

/**
 * The last wrap, so a text that changed only from its last line on wraps just those lines again: `wrapTextWithAnsi`
 * wraps each line on its own after the ANSI codes the lines before it left active (`splitLinesWithAnsi`).
 */
type WrapState = {
	/** The text that `lines` renders. Tabs expand one character at a time, so a kept prefix needs no expanding again. */
	readonly text: string;
	readonly width: number;
	readonly lines: readonly string[];
	/** Where the last line of `text` starts; 0 when the text has one line or a lone CR, which a later LF would join, ends its last break. */
	readonly lastLineStart: number;
	/** The codes active where the last line starts and the content rows before it, once something needed them. */
	lastLine?: { readonly codes: string; readonly rowsBefore: number };
};

/** Where the last line of `text` starts, or 0 when it has one line or its last break is a lone CR. */
function lastLineStartOf(text: string): number {
	const newline = text.lastIndexOf("\n");
	return text.indexOf("\r", newline + 1) === -1 ? newline + 1 : 0;
}

/** Replace tabs with 3 spaces. */
function expandTabs(text: string): string {
	return text.replace(/\t/g, "   ");
}

/** Keep only the inputs to a wrap with offsets, not another copy of the rendered text. */
function trackTextSource(
	lines: string[],
	identity: symbol,
	text: string,
	width: number,
	{ paddingX, paddingY }: { paddingX: number; paddingY: number },
): void {
	deferSourceMapping(lines, () => {
		const document: SourceDocument = {
			identity,
			get text() {
				return stripTerminalSequences(expandTabs(text));
			},
			enclosures: [],
			plainRanges() {
				const ranges: SourceRanges[] = [];
				wrapTextWithAnsi(expandTabs(text), width, (start, end) => ranges.push(linearRanges(start, end - start)));
				return ranges;
			},
		};
		return lines.map((_, row) =>
			row < paddingY || row >= lines.length - paddingY
				? null
				: {
						document,
						ranges: emptyRanges,
						sourceRow: row - paddingY,
						columnOffset: paddingX,
					},
		);
	});
}

/**
 * Text component - displays multi-line text with word wrapping
 */
export class Text implements Component {
	private text: string;
	private readonly selectionIdentity = Symbol();
	private paddingX: number; // Left/right padding
	private paddingY: number; // Top/bottom padding
	private customBgFn?: (text: string) => string;

	// Cache for rendered output
	private cachedText?: string;
	private cachedWidth?: number;
	private cachedLines?: string[];
	private wrapState?: WrapState;
	private revision = nextRenderRevision();

	constructor(text: string = "", paddingX: number = 1, paddingY: number = 1, customBgFn?: (text: string) => string) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
		this.customBgFn = customBgFn;
	}

	/** The same text keeps its wrapped lines; other text keeps the last wrap to reuse its unchanged rows. */
	setText(text: string): void {
		if (text === this.text) return;
		this.markRevision();
		this.text = text;
		this.cachedText = undefined;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	setCustomBgFn(customBgFn?: (text: string) => string): void {
		this.customBgFn = customBgFn;
		this.markRevision();
		this.cachedText = undefined;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
		this.wrapState = undefined;
	}

	invalidate(): void {
		this.cachedText = undefined;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
		this.wrapState = undefined;
		this.markRevision();
	}

	/** Instances that expose a revision advance the shared clock; others (e.g. an animated subclass) stay local. */
	private markRevision(): void {
		this.revision = this.getRenderRevision() === undefined ? this.revision + 1 : nextRenderRevision();
	}

	/** Exact `Text` instances only: a subclass may render more than its text and opts in with {@link textRenderRevision}. */
	getRenderRevision(): number | undefined {
		return Object.getPrototypeOf(this) === Text.prototype ? this.revision : undefined;
	}

	/** Revision of the text, padding and background state this class renders. */
	protected textRenderRevision(): number {
		return this.revision;
	}

	render(width: number): string[] {
		// Check cache
		if (this.cachedLines && this.cachedText === this.text && this.cachedWidth === width) {
			return this.cachedLines;
		}

		// Don't render anything if there's no actual text
		if (!this.text || this.text.trim() === "") {
			const result: string[] = [];
			this.cachedText = this.text;
			this.cachedWidth = width;
			this.cachedLines = result;
			this.wrapState = undefined;
			return result;
		}

		// Reduce margins when necessary so content and padding fit within the available width.
		const paddingX = Math.min(this.paddingX, Math.max(0, Math.floor((width - 1) / 2)));
		const contentWidth = Math.max(1, width - paddingX * 2);

		// Add margins and background to each wrapped line (wrapping preserves ANSI codes but does NOT pad)
		const leftMargin = " ".repeat(paddingX);
		const rightMargin = " ".repeat(paddingX);
		const padLine = (line: string): string => {
			const lineWithMargins = leftMargin + line + rightMargin;
			// Apply background if specified (this also pads to full width)
			if (this.customBgFn) return applyBackgroundToLine(lineWithMargins, width, this.customBgFn);
			// No background - just pad to width with spaces
			return lineWithMargins + " ".repeat(Math.max(0, width - visibleWidth(lineWithMargins)));
		};
		const grown = this.wrapGrownText(this.text, width, contentWidth, padLine);
		const contentLines = grown?.contentLines ?? wrapTextWithAnsi(expandTabs(this.text), contentWidth).map(padLine);

		// Add top/bottom padding (empty lines)
		const emptyLine = " ".repeat(width);
		const emptyLines: string[] = [];
		for (let i = 0; i < this.paddingY; i++) {
			const line = this.customBgFn ? applyBackgroundToLine(emptyLine, width, this.customBgFn) : emptyLine;
			emptyLines.push(line);
		}

		const result = [...emptyLines, ...contentLines, ...emptyLines];
		trackTextSource(result, this.selectionIdentity, this.text, contentWidth, {
			paddingX,
			paddingY: emptyLines.length,
		});
		flattenLines(result);

		// Update cache
		this.cachedText = this.text;
		this.cachedWidth = width;
		this.cachedLines = result;
		this.wrapState = {
			text: this.text,
			width,
			lines: result,
			lastLineStart: lastLineStartOf(this.text),
			lastLine: grown?.lastLine,
		};

		return result.length > 0 ? result : [""];
	}

	/**
	 * The content rows of a text that keeps every line of the last wrapped text before its last line: those rows are
	 * kept and the rest is wrapped again. `undefined` when the last wrap cannot be reused.
	 */
	private wrapGrownText(
		text: string,
		width: number,
		contentWidth: number,
		padLine: (line: string) => string,
	): { contentLines: string[]; lastLine: { codes: string; rowsBefore: number } } | undefined {
		const previous = this.wrapState;
		if (previous === undefined || previous.width !== width || previous.lastLineStart === 0) return undefined;
		if (!text.startsWith(previous.text.slice(0, previous.lastLineStart))) return undefined;
		const previousRows = previous.lines.slice(this.paddingY, previous.lines.length - this.paddingY);
		let lastLine = previous.lastLine;
		if (lastLine === undefined) {
			const sourceLines = splitLinesWithAnsi(expandTabs(previous.text));
			const source = sourceLines[sourceLines.length - 1] ?? "";
			const codes = source.slice(0, source.length - expandTabs(previous.text.slice(previous.lastLineStart)).length);
			lastLine = { codes, rowsBefore: previousRows.length - wrapTextWithAnsi(source, contentWidth).length };
		}
		const contentLines = previousRows.slice(0, lastLine.rowsBefore);
		const sourceLines = splitLinesWithAnsi(lastLine.codes + expandTabs(text.slice(previous.lastLineStart)));
		let rowsBefore = contentLines.length;
		for (let index = 0; index < sourceLines.length; index++) {
			if (index === sourceLines.length - 1) rowsBefore = contentLines.length;
			for (const line of wrapTextWithAnsi(sourceLines[index] ?? "", contentWidth)) contentLines.push(padLine(line));
		}
		const source = sourceLines[sourceLines.length - 1] ?? "";
		const codes = source.slice(0, source.length - expandTabs(text.slice(lastLineStartOf(text))).length);
		return { contentLines, lastLine: { codes, rowsBefore } };
	}
}
