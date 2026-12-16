import { BoundedCache } from "@earendil-works/pi-tui";
import * as Diff from "diff";
import { getActiveTheme, getLanguageFromPath, highlightCode, type Theme } from "../../modes/interactive/theme/theme.ts";
import { supportsLanguage } from "../../utils/syntax-highlight.ts";

export type ToolDiffThemeColor = "muted" | "toolDiffAdded" | "toolDiffContext" | "toolDiffRemoved";
export type ToolDiffThemeBg = "toolErrorBg" | "toolSuccessBg";

export type ToolDiffTheme = {
	fg: (name: ToolDiffThemeColor, text: string) => string;
	bg: (name: ToolDiffThemeBg, text: string) => string;
	inverse: (text: string) => string;
};

export type RenderToolDiffOptions = {
	filePath?: string;
	theme: ToolDiffTheme;
};

type RenderableAddedDiffLine = { content: string; kind: "added"; lineNumber: string; sign: "+" };
type RenderableRemovedDiffLine = { content: string; kind: "removed"; lineNumber: string; sign: "-" };
type RenderableContextDiffLine = { content: string; kind: "context"; lineNumber: string; sign: " " };
type RenderableContentDiffLine = RenderableAddedDiffLine | RenderableContextDiffLine | RenderableRemovedDiffLine;
type RenderableDiffLine = RenderableContentDiffLine | { kind: "meta"; text: string };

function parseRenderableDiffLine(line: string): RenderableDiffLine {
	const match = line.match(/^([+\- ])(\s*\d*)\s(.*)$/);
	if (!match) return { kind: "meta", text: line };

	const sign = match[1];
	const lineNumber = match[2];
	if ((sign !== "+" && sign !== "-" && sign !== " ") || lineNumber === undefined) return { kind: "meta", text: line };

	const content = match[3] ?? "";
	if (sign === "+") return { content, kind: "added", lineNumber, sign };
	if (sign === "-") return { content, kind: "removed", lineNumber, sign };
	return { content, kind: "context", lineNumber, sign };
}

function replaceTabs(text: string): string {
	return text.replace(/\t/g, "   ");
}

type HighlightContent = (content: string) => string;

/**
 * Highlighted line contents by language and content. A tool card renders its whole diff again on every rebuild
 * (expand toggle, invalidation, execution start, result), and highlighting each line was most of that cost.
 * Highlighting styles with the active theme, so the cache empties whenever another theme instance becomes active.
 */
const highlightedContents = new BoundedCache<string, string>({
	name: "tool-diff.highlight",
	maxEntries: 16_384,
	maxBytes: 8 * 1024 * 1024,
	sizeOf: (key, value) => (key.length + value.length) * 2,
});
let highlightedContentsTheme: Theme | undefined;

function highlightPlainContent(plainContent: string, language: string | undefined): string {
	try {
		return highlightCode(plainContent, language)[0] ?? plainContent;
	} catch {
		return plainContent;
	}
}

/** Highlights the contents of one diff, resolving its language and the cache's theme once. */
function contentHighlighter(filePath: string | undefined): HighlightContent {
	if (!filePath) return replaceTabs;
	const language = getLanguageFromPath(filePath);
	const activeTheme = getActiveTheme();
	if (activeTheme === undefined) return (content) => highlightPlainContent(replaceTabs(content), language);
	if (activeTheme !== highlightedContentsTheme) {
		highlightedContents.clear();
		highlightedContentsTheme = activeTheme;
	}
	// An unsupported language renders in one plain style, so every such language shares the empty prefix.
	const keyPrefix = language !== undefined && supportsLanguage(language) ? `${language}\0` : "\0";
	return (content) => {
		const plainContent = replaceTabs(content);
		const key = keyPrefix + plainContent;
		const cached = highlightedContents.get(key);
		if (cached !== undefined) return cached;
		const highlighted = highlightPlainContent(plainContent, language);
		highlightedContents.set(key, highlighted);
		return highlighted;
	};
}

function renderInlineDiff(
	oldContent: string,
	newContent: string,
	theme: ToolDiffTheme,
): { added: string; removed: string } {
	const parts = Diff.diffWords(replaceTabs(oldContent), replaceTabs(newContent));
	let added = "";
	let removed = "";
	let firstAdded = true;
	let firstRemoved = true;

	for (const part of parts) {
		if (part.added) {
			let value = part.value;
			if (firstAdded) {
				const leadingWhitespace = value.match(/^(\s*)/)?.[1] ?? "";
				added += leadingWhitespace;
				value = value.slice(leadingWhitespace.length);
				firstAdded = false;
			}
			if (value) added += theme.inverse(value);
			continue;
		}

		if (part.removed) {
			let value = part.value;
			if (firstRemoved) {
				const leadingWhitespace = value.match(/^(\s*)/)?.[1] ?? "";
				removed += leadingWhitespace;
				value = value.slice(leadingWhitespace.length);
				firstRemoved = false;
			}
			if (value) removed += theme.inverse(value);
			continue;
		}

		added += part.value;
		removed += part.value;
	}

	return { added, removed };
}

function renderToolDiffLine(
	line: RenderableContentDiffLine,
	highlight: HighlightContent,
	theme: ToolDiffTheme,
	contentOverride?: string,
): string {
	const lineNumber = theme.fg("muted", line.lineNumber);
	if (line.kind === "context") {
		return `${theme.fg("toolDiffContext", line.sign)}${lineNumber} ${highlight(line.content)}`;
	}

	const diffColor = line.kind === "added" ? "toolDiffAdded" : "toolDiffRemoved";
	const background = line.kind === "added" ? "toolSuccessBg" : "toolErrorBg";
	const content =
		contentOverride === undefined ? highlight(line.content) : theme.fg(diffColor, replaceTabs(contentOverride));
	const rendered = `${theme.fg(diffColor, line.sign)}${lineNumber} ${content}`;
	return theme.bg(background, rendered);
}

export function countDiffChanges(diffText: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of diffText.split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) added++;
		else if (line.startsWith("-")) removed++;
	}
	return { added, removed };
}

export function renderToolDiff(diffText: string, options: RenderToolDiffOptions): string {
	const highlight = contentHighlighter(options.filePath);
	const parsedLines = diffText.split("\n").map(parseRenderableDiffLine);
	const rendered: string[] = [];
	let index = 0;

	while (index < parsedLines.length) {
		const line = parsedLines[index];
		if (!line) {
			index++;
			continue;
		}

		if (line.kind !== "removed") {
			rendered.push(
				line.kind === "meta"
					? options.theme.fg("toolDiffContext", line.text)
					: renderToolDiffLine(line, highlight, options.theme),
			);
			index++;
			continue;
		}

		const removedLines: RenderableRemovedDiffLine[] = [];
		while (parsedLines[index]?.kind === "removed") {
			const removedLine = parsedLines[index];
			if (removedLine?.kind === "removed") removedLines.push(removedLine);
			index++;
		}

		const addedLines: RenderableAddedDiffLine[] = [];
		while (parsedLines[index]?.kind === "added") {
			const addedLine = parsedLines[index];
			if (addedLine?.kind === "added") addedLines.push(addedLine);
			index++;
		}

		const pairedCount = Math.min(removedLines.length, addedLines.length);
		for (let pairIndex = 0; pairIndex < pairedCount; pairIndex++) {
			const removedLine = removedLines[pairIndex];
			const addedLine = addedLines[pairIndex];
			if (!removedLine || !addedLine) continue;

			const inline = renderInlineDiff(removedLine.content, addedLine.content, options.theme);
			rendered.push(renderToolDiffLine(removedLine, highlight, options.theme, inline.removed));
			rendered.push(renderToolDiffLine(addedLine, highlight, options.theme, inline.added));
		}

		for (const removedLine of removedLines.slice(pairedCount))
			rendered.push(renderToolDiffLine(removedLine, highlight, options.theme));
		for (const addedLine of addedLines.slice(pairedCount))
			rendered.push(renderToolDiffLine(addedLine, highlight, options.theme));
	}

	return rendered.join("\n");
}
