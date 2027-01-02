/**
 * Shared truncation utilities for tool outputs.
 *
 * Truncation is based on two independent limits - whichever is hit first wins:
 * - Line limit (default: 2000 lines)
 * - Byte limit (default: 50KB)
 *
 * Never returns partial lines (except bash tail truncation edge case).
 */

import { decodeUtf8, detachedCopy, encodeUtf8, utf8ByteLength } from "./encoding.ts";

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024; // 50KB
export const GREP_MAX_LINE_LENGTH = 500; // Max chars per grep match line

export interface TruncationResult {
	/** The truncated content */
	content: string;
	/** Whether truncation occurred */
	truncated: boolean;
	/** Which limit was hit: "lines", "bytes", or null if not truncated */
	truncatedBy: "lines" | "bytes" | null;
	/** Total number of lines in the original content */
	totalLines: number;
	/** Total number of bytes in the original content */
	totalBytes: number;
	/** Number of complete lines in the truncated output */
	outputLines: number;
	/** Number of bytes in the truncated output */
	outputBytes: number;
	/** Whether the last line was partially truncated (only for tail truncation edge case) */
	lastLinePartial: boolean;
	/** Whether the first line exceeded the byte limit (for head truncation) */
	firstLineExceedsLimit: boolean;
	/** The max lines limit that was applied */
	maxLines: number;
	/** The max bytes limit that was applied */
	maxBytes: number;
}

export interface TruncationOptions {
	/** Maximum number of lines (default: 2000) */
	maxLines?: number;
	/** Maximum number of bytes (default: 50KB) */
	maxBytes?: number;
}

function countLines(content: string): number {
	let totalLines = 0;
	for (let start = 0; start < content.length;) {
		totalLines++;
		const lf = content.indexOf("\n", start);
		if (lf < 0) break;
		start = lf + 1;
	}
	return totalLines;
}

/**
 * Format bytes as human-readable size.
 */
export function formatSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes}B`;
	} else if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)}KB`;
	} else {
		return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
	}
}

/**
 * Truncate content from the head (keep first N lines/bytes).
 * Suitable for file reads where you want to see the beginning.
 *
 * Never returns partial lines. If first line exceeds byte limit,
 * returns empty content with firstLineExceedsLimit=true.
 */
export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
	return head(content, utf8ByteLength(content), options).truncation;
}

interface HeadResult {
	truncation: TruncationResult;
	oversizedLineBytes?: number;
}

/** A text read still owns the source bytes. Only a replacement character can hide a change in encoded length. */
export function truncateUtf8Head(bytes: Uint8Array): HeadResult {
	const text = decodeUtf8(bytes);
	const totalBytes = text.includes("\uFFFD") ? utf8ByteLength(text) : bytes.byteLength;
	return head(text, totalBytes, {}, bytes);
}

function head(content: string, totalBytes: number, options: TruncationOptions, source?: Uint8Array): HeadResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalLines = countLines(content);

	// Check if no truncation needed
	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return {
			truncation: {
				content,
				truncated: false,
				truncatedBy: null,
				totalLines,
				totalBytes,
				outputLines: totalLines,
				outputBytes: totalBytes,
				lastLinePartial: false,
				firstLineExceedsLimit: false,
				maxLines,
				maxBytes,
			},
		};
	}

	// A byte budget admits at most maxBytes + 1 blank lines. Inspect one more to detect byte overflow.
	// Even a zero-line limit must report an oversized first line.
	const lineBound = maxLines > 0 ? Math.ceil(maxLines) : 1;
	const byteBound = maxBytes >= 0 ? Math.floor(maxBytes) + 2 : totalLines;
	const candidates = Math.min(totalLines, lineBound, byteBound);
	const lines = content.split("\n", candidates);
	const firstLineBytes =
		totalLines === 1
			? totalBytes - Number(content.endsWith("\n"))
			: source?.byteLength === totalBytes
				? source.indexOf(10)
				: utf8ByteLength(lines[0]);
	if (firstLineBytes > maxBytes) {
		return {
			oversizedLineBytes: firstLineBytes,
			truncation: {
				content: "",
				truncated: true,
				truncatedBy: "bytes",
				totalLines,
				totalBytes,
				outputLines: 0,
				outputBytes: 0,
				lastLinePartial: false,
				firstLineExceedsLimit: true,
				maxLines,
				maxBytes,
			},
		};
	}

	// Collect complete lines that fit
	let outputLines = 0;
	let outputBytesCount = 0;
	let truncatedBy: "lines" | "bytes" = "lines";

	for (let i = 0; i < lines.length && i < maxLines; i++) {
		const line = lines[i];
		const lineBytes = i === 0 ? firstLineBytes : utf8ByteLength(line) + 1;

		if (outputBytesCount + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			break;
		}

		outputLines++;
		outputBytesCount += lineBytes;
	}

	// A substring (including a one-element join) can pin the whole decoded file. Decode the bounded prefix
	// separately. If malformed UTF-8 changed the byte count, locate its end using the original line breaks.
	let end = outputBytesCount;
	if (source && source.byteLength !== totalBytes) {
		end = -1;
		for (let i = 0; i < outputLines; i++) end = source.indexOf(10, end + 1);
		if (end < 0) end = 0;
	}
	lines.length = outputLines;
	return {
		truncation: {
			content: source ? decodeUtf8(source.subarray(0, end)) : lines.join("\n"),
			truncated: true,
			truncatedBy,
			totalLines,
			totalBytes,
			outputLines,
			outputBytes: outputBytesCount,
			lastLinePartial: false,
			firstLineExceedsLimit: false,
			maxLines,
			maxBytes,
		},
	};
}

/**
 * Truncate content from the tail (keep last N lines/bytes).
 * Suitable for bash output where you want to see the end (errors, final results).
 *
 * May return partial first line if the last line of original content exceeds byte limit.
 */
export function truncateTail(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	// ASCII needs no UTF-8 width calculation, either for the whole input or for individual rows.
	const ascii = content.length === 0 || !/[\u0080-\uffff]/.test(content);
	const totalBytes = ascii ? content.length : utf8ByteLength(content);
	const totalLines = countLines(content);

	// Check if no truncation needed
	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return {
			content,
			truncated: false,
			truncatedBy: null,
			totalLines,
			totalBytes,
			outputLines: totalLines,
			outputBytes: totalBytes,
			lastLinePartial: false,
			firstLineExceedsLimit: false,
			maxLines,
			maxBytes,
		};
	}

	// A terminal LF counts towards totalBytes but does not introduce another line.
	const end = content.length - Number(content.endsWith("\n"));
	let start = end;
	let outputLines = 0;
	let outputBytes = 0;
	let truncatedBy: "lines" | "bytes" = "lines";
	let partial: string | undefined;

	// The kept rows form one contiguous range. Account for the separator only between rows.
	while (outputLines < totalLines && outputLines < maxLines) {
		const lineEnd = start - Number(outputLines > 0);
		const lineStart = lineEnd === 0 ? 0 : content.lastIndexOf("\n", lineEnd - 1) + 1;
		const bytes = ascii ? lineEnd - lineStart : utf8ByteLength(content.slice(lineStart, lineEnd));
		const nextBytes = outputBytes + bytes + Number(outputLines > 0);
		if (nextBytes > maxBytes) {
			truncatedBy = "bytes";
			if (outputLines === 0) {
				partial = truncateStringToBytesFromEnd(content.slice(lineStart, lineEnd), maxBytes);
				outputLines = 1;
				outputBytes = utf8ByteLength(partial);
			}
			break;
		}
		start = lineStart;
		outputLines++;
		outputBytes = nextBytes;
	}

	// A partial last row can itself fill the line budget.
	if (outputLines >= maxLines && outputBytes <= maxBytes) truncatedBy = "lines";

	return {
		// Detach the suffix from the discarded input without replacing lone UTF-16 surrogates.
		content: partial ?? detachedCopy(content.slice(start, end)),
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines,
		outputBytes,
		lastLinePartial: partial !== undefined,
		firstLineExceedsLimit: false,
		maxLines,
		maxBytes,
	};
}

/**
 * Truncate a string to fit within a byte limit (from the end).
 * Handles multi-byte UTF-8 characters correctly.
 */
function truncateStringToBytesFromEnd(str: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	// Each code unit costs at least one UTF-8 byte. The extra unit keeps a split surrogate
	// at the start of this window outside the returned bytes.
	const buf = encodeUtf8(str.slice(-Math.ceil(maxBytes) - 1));

	// Start from the end, skip maxBytes back
	let start = buf.length - maxBytes;

	// Find a valid UTF-8 boundary (start of a character)
	while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
		start++;
	}

	return decodeUtf8(buf.subarray(start));
}

/**
 * Truncate a single line to max characters, adding [truncated] suffix.
 * Used for grep match lines.
 */
export function truncateLine(
	line: string,
	maxChars: number = GREP_MAX_LINE_LENGTH,
): { text: string; wasTruncated: boolean } {
	if (line.length <= maxChars) {
		return { text: line, wasTruncated: false };
	}
	return { text: `${line.slice(0, maxChars)}... [truncated]`, wasTruncated: true };
}

export interface MiddleTruncationResult {
	/** The start and end of the content with a `…N chars truncated…` marker between them. */
	content: string;
	truncated: boolean;
	/** Characters left out. */
	removedChars: number;
	totalBytes: number;
	totalLines: number;
}

/**
 * Keep the start and the end of `content`, half of `maxBytes` each, and replace the middle with a
 * `…N chars truncated…` marker, like Codex does for tool output. Cuts only at character boundaries.
 */
export function truncateMiddle(content: string, maxBytes: number): MiddleTruncationResult {
	const buf = encodeUtf8(content);
	const totalLines = countLines(content);
	if (buf.length <= maxBytes) {
		return { content, truncated: false, removedChars: 0, totalBytes: buf.length, totalLines };
	}
	// Continuation bytes (10xxxxxx) are not character starts.
	const isBoundary = (index: number) => index >= buf.length || (buf[index] & 0xc0) !== 0x80;
	let headEnd = Math.floor(maxBytes / 2);
	while (headEnd > 0 && !isBoundary(headEnd)) headEnd--;
	let tailStart = buf.length - (maxBytes - Math.floor(maxBytes / 2));
	while (tailStart < buf.length && !isBoundary(tailStart)) tailStart++;
	const head = decodeUtf8(buf.subarray(0, headEnd));
	const tail = decodeUtf8(buf.subarray(tailStart));
	const removedChars = Array.from(decodeUtf8(buf.subarray(headEnd, tailStart))).length;
	return {
		content: `${head}…${removedChars} chars truncated…${tail}`,
		truncated: true,
		removedChars,
		totalBytes: buf.length,
		totalLines,
	};
}
