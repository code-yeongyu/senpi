import {
	createDefaultReadSummary,
	prepareReadFolder,
	type ReadFolder,
} from "@earendil-works/pi-agent-core/read-folders";
import type { TextContent } from "@earendil-works/pi-ai";
import { modelOnlyText } from "./model-only-text.ts";
import { DEFAULT_MAX_BYTES, formatSize, type TruncationResult, truncateUtf8Head } from "./truncate.ts";

export interface ReadToolDetails {
	truncation?: TruncationResult;
}

/** Avoid a native search call per tiny row. Scan the first 64 bytes before handing long rows to indexOf. */
function nextLineFeed(bytes: Uint8Array, start: number): number {
	const end = Math.min(start + 64, bytes.length);
	for (let i = start; i < end; i++) {
		if (bytes[i] === 10) return i;
	}
	return end === bytes.length ? -1 : bytes.indexOf(10, end);
}

/** Count all file rows, but decode only the selection. LF cannot be part of a multibyte UTF-8 sequence. */
function selectLines(bytes: Uint8Array, startLine: number, limit: number | undefined) {
	// The schema accepts numbers. Keep Array.slice's fractional indices and ends measured from EOF.
	const first = Math.trunc(startLine);
	const end = limit === undefined ? Infinity : Math.trunc(startLine + limit) || 0;
	let from = 0;
	let to = end === 0 ? 0 : bytes.length;
	let totalLines = 1;
	for (let i = nextLineFeed(bytes, 0); i >= 0; i = nextLineFeed(bytes, i + 1)) {
		if (totalLines === first) from = i + 1;
		if (totalLines === end) to = i;
		totalLines++;
	}
	for (let back = 0; back > end && to > 0; back--) {
		to = Math.max(0, bytes.lastIndexOf(10, to - 1));
	}
	return { selected: bytes.subarray(from, to), totalLines };
}

/**
 * What the model sees for a text file: the selected lines, folded or truncated, with a continuation notice for the
 * model alone. Undefined when the read was aborted meanwhile.
 */
export async function shapeTextRead(input: {
	path: string;
	absolutePath: string;
	bytes: Uint8Array;
	offset: number | undefined;
	limit: number | undefined;
	folder: ReadFolder | undefined;
	isAborted: () => boolean;
}): Promise<{ content: TextContent[]; details: ReadToolDetails | undefined } | undefined> {
	const { path, absolutePath, bytes, offset, limit, folder, isAborted } = input;
	let details: ReadToolDetails | undefined;
	const startLine = offset ? Math.max(0, offset - 1) : 0;
	const startLineDisplay = startLine + 1;
	const range = startLine > 0 || limit !== undefined ? selectLines(bytes, startLine, limit) : undefined;
	if (range && startLine >= range.totalLines) {
		throw new Error(`Offset ${offset} is beyond end of file (${range.totalLines} lines total)`);
	}
	const { truncation, oversizedLineBytes } = truncateUtf8Head(range?.selected ?? bytes);
	// A file read counts the empty row after a final LF. The truncation policy counts complete lines.
	const totalFileLines =
		range?.totalLines ?? truncation.totalLines + Number(bytes.length === 0 || bytes.at(-1) === 10);
	const userLimitedLines = limit === undefined ? undefined : Math.min(startLine + limit, totalFileLines) - startLine;
	// A selected grammar loads lazily here, on the first structural read for its language.
	const prepared = await prepareReadFolder(absolutePath, folder);
	if (isAborted()) return undefined;
	const summary = createDefaultReadSummary({
		path: absolutePath,
		text: truncation.content,
		offset,
		limit,
		folder: prepared,
		truncated: truncation.truncated,
	});
	let outputText: string;
	let notice: string | undefined;
	if (summary) {
		outputText = summary.text;
	} else if (oversizedLineBytes !== undefined) {
		// A fractional offset selected a whole row, but was never a valid index for the size notice.
		const firstLineSize = formatSize(Number.isInteger(startLine) ? oversizedLineBytes : 0);
		outputText = "";
		notice = `[Line ${startLineDisplay} is ${firstLineSize}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' ${path} | head -c ${DEFAULT_MAX_BYTES}]`;
		details = { truncation };
	} else if (truncation.truncated) {
		// Truncation occurred. Build an actionable continuation notice.
		const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
		const nextOffset = endLineDisplay + 1;
		outputText = truncation.content;
		if (truncation.truncatedBy === "lines") {
			notice = `[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`;
		} else {
			notice = `[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${nextOffset} to continue.]`;
		}
		details = { truncation };
	} else if (userLimitedLines !== undefined && startLine + userLimitedLines < totalFileLines) {
		const remaining = totalFileLines - (startLine + userLimitedLines);
		const nextOffset = startLine + userLimitedLines + 1;
		outputText = truncation.content;
		notice = `[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
	} else {
		// No truncation and no remaining user-limited content.
		outputText = truncation.content;
	}
	// Text adapters join parts with a newline; retain the original blank line.
	const content: TextContent[] =
		outputText || notice === undefined
			? [{ type: "text", text: notice === undefined ? outputText : `${outputText}\n` }]
			: [];
	if (notice !== undefined) content.push(modelOnlyText(notice));
	return { content, details };
}
