/**
 * Presentation for the write tool.
 *
 * Renderers live apart from the implementation so a process that only displays tool output does not
 * load the execution path or its typebox parameter schema. `write.ts` spreads these into its
 * definition, so the tool's public shape is unchanged.
 */

import { Container, Text } from "@earendil-works/pi-tui";
import { keyHint } from "../../../modes/interactive/components/keybinding-hints.ts";
import {
	getActiveTheme,
	getLanguageFromPath,
	highlightCode,
	type Theme,
} from "../../../modes/interactive/theme/theme.ts";
import type { ToolDefinition, ToolRenderResultOptions } from "../../extensions/types.ts";
import { renderToolDiff } from "../diff-render.ts";
import { normalizeDisplayText, renderToolPath, replaceTabs, str } from "../render-utils.ts";
import { formatWriteResult } from "../write-result.ts";

/**
 * Streamed content kept line by line, so a delta normalizes and styles only the lines it changed. Normalizing drops
 * `\r` and expands tabs one character at a time, so a normalized delta appended to the kept lines equals the whole
 * content normalized.
 */
type WriteStreamCache = {
	rawPath: string | null;
	lang: string | undefined;
	/** The renderer theme and the active theme every styled line was made with; other ones rebuild the cache. */
	theme: Theme;
	activeTheme: Theme | undefined;
	rawContent: string;
	normalizedLines: string[];
	styledLines: string[];
	/** Whether a delta highlighted the first lines as one block since the cache was built. */
	prefixHighlighted: boolean;
	/** The lines up to the last one with text: the lines `trimTrailingEmptyLines` keeps. */
	textLines: number;
};
class WriteCallRenderComponent extends Text {
	stream?: WriteStreamCache;

	constructor() {
		super("", 0, 0);
	}
}
const WRITE_PARTIAL_FULL_HIGHLIGHT_LINES = 50;
function highlightSingleLine(line: string, lang: string): string {
	const highlighted = highlightCode(line, lang);
	return highlighted[0] ?? "";
}
function refreshWriteHighlightPrefix(cache: WriteStreamCache, lang: string): void {
	const prefixCount = Math.min(WRITE_PARTIAL_FULL_HIGHLIGHT_LINES, cache.normalizedLines.length);
	if (prefixCount === 0) return;
	const prefixSource = cache.normalizedLines.slice(0, prefixCount).join("\n");
	const prefixHighlighted = highlightCode(prefixSource, lang);
	for (let i = 0; i < prefixCount; i++) {
		cache.styledLines[i] = prefixHighlighted[i] ?? highlightSingleLine(cache.normalizedLines[i] ?? "", lang);
	}
	cache.prefixHighlighted = true;
}
function trimTrailingEmptyLines(lines: string[]): string[] {
	let end = lines.length;
	while (end > 0 && lines[end - 1] === "") {
		end--;
	}
	return lines.slice(0, end);
}
function buildWriteStreamCache(rawPath: string | null, fileContent: string, theme: Theme): WriteStreamCache {
	const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;
	const normalized = replaceTabs(normalizeDisplayText(fileContent));
	const normalizedLines = normalized.split("\n");
	return {
		rawPath,
		lang,
		theme,
		activeTheme: getActiveTheme(),
		rawContent: fileContent,
		normalizedLines,
		styledLines: lang ? highlightCode(normalized, lang) : normalizedLines.map((line) => theme.fg("toolOutput", line)),
		prefixHighlighted: false,
		textLines: trimTrailingEmptyLines(normalizedLines).length,
	};
}
function updateWriteStreamCache(
	cache: WriteStreamCache | undefined,
	rawPath: string | null,
	fileContent: string,
	theme: Theme,
): WriteStreamCache {
	if (
		cache === undefined ||
		cache.rawPath !== rawPath ||
		cache.theme !== theme ||
		cache.activeTheme !== getActiveTheme() ||
		!fileContent.startsWith(cache.rawContent)
	) {
		return buildWriteStreamCache(rawPath, fileContent, theme);
	}
	if (fileContent.length === cache.rawContent.length) return cache;

	const segments = replaceTabs(normalizeDisplayText(fileContent.slice(cache.rawContent.length))).split("\n");
	cache.rawContent = fileContent;
	const lastIndex = cache.normalizedLines.length - 1;
	cache.normalizedLines[lastIndex] += segments[0];
	for (let i = 1; i < segments.length; i++) cache.normalizedLines.push(segments[i]);
	const { lang } = cache;
	// Only lines from `lastIndex` on changed. A delta that reaches the prefix highlights it again as one block, which
	// restyles every line in it; a prefix that ends before `lastIndex` stays as the last delta highlighted it.
	const refreshPrefix =
		lang !== undefined && (lastIndex < WRITE_PARTIAL_FULL_HIGHLIGHT_LINES || !cache.prefixHighlighted);
	for (let index = lastIndex; index < cache.normalizedLines.length; index++) {
		const line = cache.normalizedLines[index];
		if (refreshPrefix && index < WRITE_PARTIAL_FULL_HIGHLIGHT_LINES) cache.styledLines[index] = "";
		else cache.styledLines[index] = lang ? highlightSingleLine(line, lang) : theme.fg("toolOutput", line);
		if (line !== "") cache.textLines = index + 1;
	}
	if (refreshPrefix) refreshWriteHighlightPrefix(cache, lang);
	return cache;
}
/** Unified `+`-prefixed preview of a whole-file write, used once the model finished streaming args. */
function generateAddedContentDiff(content: string, visibleLineCount: number): string {
	const visibleLines = trimTrailingEmptyLines(content.split("\n"));
	const lineNumWidth = String(Math.max(1, visibleLines.length)).length;
	const output: string[] = [];
	for (let index = 0; index < Math.min(visibleLineCount, visibleLines.length); index++) {
		output.push(`+${String(index + 1).padStart(lineNumWidth, " ")} ${visibleLines[index] ?? ""}`);
	}
	if (visibleLines.length > visibleLineCount) output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
	return output.join("\n");
}
/** `stream` holds the lines of content that is still streaming; complete content renders as the diff view. */
function formatWriteCall(
	args: { path?: string; file_path?: string; content?: string } | undefined,
	options: ToolRenderResultOptions,
	theme: Theme,
	stream: WriteStreamCache | undefined,
	cwd: string,
): string {
	const rawPath = str(args?.file_path ?? args?.path);
	const fileContent = str(args?.content);
	const pathDisplay = renderToolPath(rawPath, theme, cwd);
	const title = `${theme.fg("toolTitle", theme.bold("write"))} ${pathDisplay}`;
	if (fileContent === null) return `${title}\n\n${theme.fg("error", "[invalid content arg - expected string]")}`;
	if (!fileContent) return title;

	let totalLines: number;
	let maxLines: number;
	let body: string;
	if (stream) {
		totalLines = stream.textLines;
		maxLines = options.expanded ? totalLines : 10;
		// Highlighted lines keep the trailing empty lines that fall within the first ten; plain lines are trimmed first.
		body = stream.styledLines.slice(0, stream.lang ? maxLines : Math.min(maxLines, totalLines)).join("\n");
	} else {
		const normalizedContent = replaceTabs(normalizeDisplayText(fileContent));
		totalLines = trimTrailingEmptyLines(normalizedContent.split("\n")).length;
		maxLines = options.expanded ? totalLines : 10;
		body = renderToolDiff(generateAddedContentDiff(normalizedContent, maxLines), {
			filePath: rawPath ?? undefined,
			theme,
		});
	}
	const remaining = totalLines - maxLines;
	if (remaining <= 0) return `${title}\n\n${body}`;
	return `${title}\n\n${body}${theme.fg("muted", `\n... (${remaining} more lines, ${totalLines} total,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

export const writeRenderers: Pick<ToolDefinition<any, any>, "renderCall" | "renderResult"> = {
	renderCall(args, theme, context) {
		const renderArgs = args as { path?: string; file_path?: string; content?: string } | undefined;
		const rawPath = str(renderArgs?.file_path ?? renderArgs?.path);
		const fileContent = str(renderArgs?.content);
		const component =
			(context.lastComponent as WriteCallRenderComponent | undefined) ?? new WriteCallRenderComponent();
		// Complete arguments render through the diff view, which reads no streamed lines.
		component.stream =
			fileContent !== null && !context.argsComplete
				? updateWriteStreamCache(component.stream, rawPath, fileContent, theme)
				: undefined;
		component.setText(
			formatWriteCall(
				renderArgs,
				{ expanded: context.expanded, isPartial: context.isPartial },
				theme,
				component.stream,
				context.cwd,
			),
		);
		return component;
	},
	renderResult(result, _options, theme, context) {
		const output = formatWriteResult({ ...result, isError: context.isError }, theme);
		if (!output) {
			const component = (context.lastComponent as Container | undefined) ?? new Container();
			component.detachAll();
			return component;
		}
		const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
		text.setText(output);
		return text;
	},
};
