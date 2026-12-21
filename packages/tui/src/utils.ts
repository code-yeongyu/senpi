import { eastAsianWidth } from "get-east-asian-width";
import { CACHE_ENTRY_OVERHEAD_BYTES, CacheBudget } from "./bounded-cache.ts";

// segmenters (shared instance)
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

/**
 * Get the shared grapheme segmenter instance.
 */
export function getGraphemeSegmenter(): Intl.Segmenter {
	return graphemeSegmenter;
}

/**
 * Get the shared word segmenter instance.
 */
export function getWordSegmenter(): Intl.Segmenter {
	return wordSegmenter;
}

// Code points that can share a grapheme cluster with a neighbour (UAX #29 GB3-GB13). JavaScript exposes no
// Grapheme_Cluster_Break property, so each joining class is matched through one it does expose: CR (GB3); Grapheme_Extend,
// Emoji_Modifier and Cf for Extend, ZWJ and the Prepend format marks (GB9, GB9b, GB11); Mc for SpacingMark (GB9a);
// Regional_Indicator (GB12, GB13); and every Lo letter outside Han, kana and the precomposed Hangul syllables
// U+AC00..U+D7A3, which covers the conjoining jamo (GB6-GB8), the Prepend letters and the Lo spacing marks such as Thai
// and Lao AM. Private use joins on some ICU builds, and Cn and Cs send code points this engine does not know, and lone
// surrogates, to the segmenter.
const GRAPHEME_JOINING_REGEX =
	/[\r\p{Grapheme_Extend}\p{Emoji_Modifier}\p{Cf}\p{Mc}\p{Regional_Indicator}\p{Co}\p{Cn}\p{Cs}[\p{Lo}--[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\uAC00-\uD7A3]]]/v;

/**
 * Iterate the grapheme clusters of `text`, the same clusters the shared grapheme segmenter yields. Text without a code
 * point that can join a neighbour is one cluster per code point, so it is iterated as a string: Intl.Segmenter clones an
 * ICU break iterator (about 1.5 KB of system malloc whose pages stay dirty after a collection frees it) for every
 * segment() call and again for every iteration of the result.
 */
export function graphemeSegments(text: string): Iterable<string> {
	return isPrintableAscii(text) || !GRAPHEME_JOINING_REGEX.test(text) ? text : segmentGraphemes(text);
}

const GRAPHEME_JOIN_UNKNOWN = 0;
const GRAPHEME_JOIN_FALSE = 1;
const GRAPHEME_JOIN_TRUE = 2;
const joiningCodePoints = new Uint8Array(0x10000);
const joiningAstralCodePoints = new Map<number, boolean>();
const JOINING_ASTRAL_CODE_POINT_LIMIT = 1024;
// Plain code units bridged between two joining runs inside one Intl.Segmenter call. Larger gaps stay plain code
// points, so a long chunk still avoids cloning an ICU break iterator over its whole length.
const GRAPHEME_WINDOW_GAP_LIMIT = 16;

function codePointJoinsNeighbour(code: number, text: string, index: number, codeUnitLength: number): boolean {
	if (code <= 0xffff) {
		const cached = joiningCodePoints[code];
		if (cached !== GRAPHEME_JOIN_UNKNOWN) return cached === GRAPHEME_JOIN_TRUE;
		const joins = GRAPHEME_JOINING_REGEX.test(text.slice(index, index + codeUnitLength));
		joiningCodePoints[code] = joins ? GRAPHEME_JOIN_TRUE : GRAPHEME_JOIN_FALSE;
		return joins;
	}
	const cached = joiningAstralCodePoints.get(code);
	if (cached !== undefined) return cached;
	const joins = GRAPHEME_JOINING_REGEX.test(text.slice(index, index + codeUnitLength));
	if (joiningAstralCodePoints.size < JOINING_ASTRAL_CODE_POINT_LIMIT) joiningAstralCodePoints.set(code, joins);
	return joins;
}

function previousCodePointStart(text: string, index: number): number {
	if (index <= 0) return 0;
	const low = text.charCodeAt(index - 1);
	if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
		const high = text.charCodeAt(index - 2);
		if (high >= 0xd800 && high <= 0xdbff) return index - 2;
	}
	return index - 1;
}

function codePointEnd(text: string, index: number): number {
	if (index >= text.length) return text.length;
	const code = text.codePointAt(index) ?? 0;
	return index + (code > 0xffff ? 2 : 1);
}

function graphemeWindows(text: string): number[] {
	const length = text.length;
	// No grapheme cluster spans two adjacent code points that cannot join a neighbour, so only windows around joining
	// code points need Intl.Segmenter; plain code points outside them are one cluster each.
	const windows: number[] = [];
	let windowStart = -1;
	let windowLastJoinEnd = -1;
	let scan = 0;
	while (scan < length) {
		const code = text.codePointAt(scan) ?? 0;
		const next = scan + (code > 0xffff ? 2 : 1);
		// Apart from CR no non-ASCII code point can join a neighbour.
		if ((code >= 0x80 || code === 0x0d) && codePointJoinsNeighbour(code, text, scan, next - scan)) {
			if (windowStart < 0) {
				windowStart = previousCodePointStart(text, scan);
				windowLastJoinEnd = next;
			} else if (scan - windowLastJoinEnd <= GRAPHEME_WINDOW_GAP_LIMIT) {
				windowLastJoinEnd = next;
			} else {
				windows.push(windowStart, codePointEnd(text, windowLastJoinEnd));
				windowStart = previousCodePointStart(text, scan);
				windowLastJoinEnd = next;
			}
		}
		scan = next;
	}
	if (windowStart >= 0) windows.push(windowStart, codePointEnd(text, windowLastJoinEnd));
	return windows;
}

function* segmentGraphemes(text: string): Generator<string> {
	const length = text.length;
	const windows = graphemeWindows(text);
	let index = 0;
	for (let w = 0; w < windows.length; w += 2) {
		const start = windows[w];
		const end = windows[w + 1];
		while (index < start) {
			const next = codePointEnd(text, index);
			yield text.slice(index, next);
			index = next;
		}
		for (const { segment } of graphemeSegmenter.segment(text.slice(start, end))) yield segment;
		index = end;
	}
	while (index < length) {
		const next = codePointEnd(text, index);
		yield text.slice(index, next);
		index = next;
	}
}
/**
 * Check if a grapheme cluster (after segmentation) could possibly be an RGI emoji.
 * This is a fast heuristic to avoid the expensive rgiEmojiRegex test.
 * The tested Unicode blocks are deliberately broad to account for future
 * Unicode additions.
 */
function couldBeEmoji(segment: string): boolean {
	const cp = segment.codePointAt(0)!;
	return (
		(cp >= 0x1f000 && cp <= 0x1fbff) || // Emoji and Pictograph
		(cp >= 0x2300 && cp <= 0x23ff) || // Misc technical
		(cp >= 0x2600 && cp <= 0x27bf) || // Misc symbols, dingbats
		(cp >= 0x2b50 && cp <= 0x2b55) || // Specific stars/circles
		segment.includes("\uFE0F") || // Contains VS16 (emoji presentation selector)
		segment.length > 2 // Multi-codepoint sequences (ZWJ, skin tones, etc.)
	);
}

// Regexes for character classification (same as string-width library)
const zeroWidthRegex = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Mark}|\p{Surrogate})+$/v;
const leadingNonPrintingRegex = /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]+/v;
const nonPrintingCharRegex = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Format}|\p{Mark}|\p{Surrogate})$/v;
const markCharRegex = /^\p{Mark}$/v;
// Marks that terminals allocate cells for when attached to a base character.
// This includes Unicode spacing marks and non-spacing exceptions in legacy wcwidth tables.
const terminalSpacingMarkRegex =
	/^(?:[\p{Spacing_Mark}--[\u1734\u302E\u302F]]|[\u065F\u0F7F\u102B\u102C\u1031\u1033-\u1035\u1038\u103A-\u103E])+$/v;
const rgiEmojiRegex = /^\p{RGI_Emoji}$/v;

// Two generations: a hit in the current one costs one lookup, a hit in the previous one is promoted, and a
// current generation full by entries or bytes becomes the previous one, dropping the older.
const WIDTH_CACHE_GENERATION_SIZE = 2048;
// UTF-16 bytes: 2 per code unit of each key, plus the per-entry overhead.
const WIDTH_CACHE_GENERATION_BYTES = 1024 * 1024;
// Longer strings are measured on every call instead of being kept as keys.
const WIDTH_CACHE_MAX_KEY_LENGTH = 4096;
const widthCacheBudget = new CacheBudget("utils.visible-width", 2 * WIDTH_CACHE_GENERATION_BYTES);
let widthCacheCurrent = new Map<string, number>();
let widthCachePrevious = new Map<string, number>();
let widthCacheCurrentBytes = 0;
let widthCachePreviousBytes = 0;
let widthCacheHits = 0;
let widthCacheMisses = 0;

interface WidthCacheStats {
	readonly hits: number;
	readonly misses: number;
	readonly currentSize: number;
	readonly previousSize: number;
	readonly totalRetained: number;
}

function rotateWidthCache(): void {
	widthCacheBudget.release(widthCachePreviousBytes, widthCachePrevious.size);
	widthCachePrevious = widthCacheCurrent;
	widthCachePreviousBytes = widthCacheCurrentBytes;
	widthCacheCurrent = new Map<string, number>();
	widthCacheCurrentBytes = 0;
}

function setWidthCache(str: string, width: number): void {
	const bytes = str.length * 2 + CACHE_ENTRY_OVERHEAD_BYTES;
	// Over the shared budget this cache drops its own generations, oldest first, and caches nothing when even
	// dropping both would not make room.
	if (widthCacheBudget.overBudget(bytes) > widthCacheBudget.bytes) return;
	while (widthCacheBudget.overBudget(bytes) > 0 && (widthCachePrevious.size > 0 || widthCacheCurrent.size > 0)) {
		rotateWidthCache();
	}
	widthCacheCurrent.set(str, width);
	widthCacheCurrentBytes += bytes;
	widthCacheBudget.charge(bytes, 1);
	if (
		widthCacheCurrent.size >= WIDTH_CACHE_GENERATION_SIZE ||
		widthCacheCurrentBytes >= WIDTH_CACHE_GENERATION_BYTES
	) {
		rotateWidthCache();
	}
}

export function __widthCacheStats(): WidthCacheStats | undefined {
	if (process.env.PI_TUI_TEST_SEAMS !== "1") {
		return undefined;
	}
	return {
		hits: widthCacheHits,
		misses: widthCacheMisses,
		currentSize: widthCacheCurrent.size,
		previousSize: widthCachePrevious.size,
		totalRetained: widthCacheCurrent.size + widthCachePrevious.size,
	};
}

export const cjkBreakRegex =
	/[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;

// CJK letters remain part of words and paths; only punctuation can separate prose from completions.
export const cjkPunctuationRegex = new RegExp(
	// oxlint-disable-next-line senpi-copy/no-em-dash-copy -- This character class recognizes punctuation; it is not displayed copy.
	`(?:(?=\\p{Punctuation})${cjkBreakRegex.source}|[，．：；！？（）［］｛｝“”‘’…—])`,
	"u",
);
export const autocompleteSeparatorRegex = new RegExp(`(?:\\s|${cjkPunctuationRegex.source})`, "u");
export const autocompleteBoundaryRegex = new RegExp(`(?:^|${autocompleteSeparatorRegex.source})`, "u");

function isPrintableAscii(str: string): boolean {
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) {
			return false;
		}
	}
	return true;
}

// Exact white-space set String.prototype.trim removes (ECMAScript WhiteSpace + LineTerminator), checked without
// allocating a trimmed copy.
function isTrimWhitespaceCodeUnit(code: number): boolean {
	if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true;
	if (code < 0x80) return false;
	return (
		code === 0xa0 ||
		code === 0x1680 ||
		(code >= 0x2000 && code <= 0x200a) ||
		code === 0x2028 ||
		code === 0x2029 ||
		code === 0x202f ||
		code === 0x205f ||
		code === 0x3000 ||
		code === 0xfeff
	);
}

function isTrimWhitespaceOnly(token: string): boolean {
	for (let index = 0; index < token.length; index++) {
		if (!isTrimWhitespaceCodeUnit(token.charCodeAt(index))) return false;
	}
	return token.length > 0;
}

function truncateFragmentToWidth(text: string, maxWidth: number): { text: string; width: number } {
	if (maxWidth <= 0 || text.length === 0) {
		return { text: "", width: 0 };
	}

	if (isPrintableAscii(text)) {
		const clipped = text.slice(0, maxWidth);
		return { text: clipped, width: clipped.length };
	}

	const hasAnsi = text.includes("\x1b");
	const hasTabs = text.includes("\t");
	if (!hasAnsi && !hasTabs) {
		let result = "";
		let width = 0;
		for (const segment of graphemeSegments(text)) {
			const w = graphemeWidth(segment);
			if (width + w > maxWidth) {
				break;
			}
			result += segment;
			width += w;
		}
		return { text: result, width };
	}

	let result = "";
	let width = 0;
	let i = 0;
	let pendingAnsi = "";

	while (i < text.length) {
		const ansi = extractAnsiCode(text, i);
		if (ansi) {
			pendingAnsi += ansi.code;
			i += ansi.length;
			continue;
		}

		if (text[i] === "\t") {
			if (width + 3 > maxWidth) {
				break;
			}
			if (pendingAnsi) {
				result += pendingAnsi;
				pendingAnsi = "";
			}
			result += "\t";
			width += 3;
			i++;
			continue;
		}

		let end = i;
		while (end < text.length && text[end] !== "\t") {
			const nextAnsi = extractAnsiCode(text, end);
			if (nextAnsi) {
				break;
			}
			end++;
		}

		for (const segment of graphemeSegments(text.slice(i, end))) {
			const w = graphemeWidth(segment);
			if (width + w > maxWidth) {
				return { text: result, width };
			}
			if (pendingAnsi) {
				result += pendingAnsi;
				pendingAnsi = "";
			}
			result += segment;
			width += w;
		}
		i = end;
	}

	return { text: result, width };
}

function finalizeTruncatedResult(
	prefix: string,
	prefixWidth: number,
	ellipsis: string,
	ellipsisWidth: number,
	maxWidth: number,
	pad: boolean,
): string {
	const reset = "\x1b[0m";
	const hyperlinkClose = getActiveOsc8Close(prefix);
	const visibleWidth = prefixWidth + ellipsisWidth;
	let result: string;

	if (ellipsis.length > 0) {
		result = `${prefix}${hyperlinkClose}${reset}${ellipsis}${reset}`;
	} else {
		result = `${prefix}${hyperlinkClose}${reset}`;
	}

	return pad ? result + " ".repeat(Math.max(0, maxWidth - visibleWidth)) : result;
}

// Cluster widths depend only on the segment string, so repeated text (CJK prose, box drawing, emoji) is measured
// once instead of re-running the Unicode regex suite. Single-code-unit graphemes use a direct table; complex
// clusters use a bounded map. Self-status and regex results are unchanged, only memoized.
const SINGLE_CODE_UNIT_WIDTH_UNKNOWN = 255;
const singleCodeUnitWidths = new Uint8Array(0x10000).fill(SINGLE_CODE_UNIT_WIDTH_UNKNOWN);
const astralCodePointWidths = new Map<number, number>();
const complexGraphemeWidths = new Map<string, number>();
const COMPLEX_GRAPHEME_WIDTH_CACHE_LIMIT = 1024;

/**
 * Calculate the terminal width of a single grapheme cluster.
 * Based on code from the string-width library, but includes a possible-emoji
 * check to avoid running the RGI_Emoji regex unnecessarily.
 */
function graphemeWidth(segment: string): number {
	if (segment.length === 1) return codePointWidthAt(segment.charCodeAt(0), segment, 0, 1);
	if (segment.length === 2) {
		const high = segment.charCodeAt(0);
		const low = segment.charCodeAt(1);
		if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) {
			return codePointWidthAt((high - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000, segment, 0, 2);
		}
	}
	const cached = complexGraphemeWidths.get(segment);
	if (cached !== undefined) return cached;
	const width = measureGraphemeWidth(segment);
	if (complexGraphemeWidths.size < COMPLEX_GRAPHEME_WIDTH_CACHE_LIMIT) complexGraphemeWidths.set(segment, width);
	return width;
}

/** Width of one code point's own cluster, memoized per code point. */
function codePointWidthAt(code: number, text: string, index: number, codeUnitLength: number): number {
	if (code >= 0x20 && code <= 0x7e) return 1;
	if (code === 0x09) return 3;
	if (code <= 0xffff) {
		const cached = singleCodeUnitWidths[code];
		if (cached !== SINGLE_CODE_UNIT_WIDTH_UNKNOWN) return cached;
		const width = measureGraphemeWidth(text.slice(index, index + codeUnitLength));
		singleCodeUnitWidths[code] = width;
		return width;
	}
	const cached = astralCodePointWidths.get(code);
	if (cached !== undefined) return cached;
	const width = measureGraphemeWidth(text.slice(index, index + codeUnitLength));
	if (astralCodePointWidths.size < COMPLEX_GRAPHEME_WIDTH_CACHE_LIMIT) astralCodePointWidths.set(code, width);
	return width;
}

function measureGraphemeWidth(segment: string): number {
	// Some marks occupy cells even without a base character.
	if (terminalSpacingMarkRegex.test(segment)) {
		return [...segment].length;
	}

	// Zero-width clusters
	if (zeroWidthRegex.test(segment)) {
		return 0;
	}

	// Emoji check with pre-filter
	if (couldBeEmoji(segment) && rgiEmojiRegex.test(segment)) {
		return 2;
	}

	// Get base visible codepoint
	const base = segment.replace(leadingNonPrintingRegex, "");
	const cp = base.codePointAt(0);
	if (cp === undefined) {
		return 0;
	}

	// Regional indicator symbols (U+1F1E6..U+1F1FF) are often rendered as
	// full-width emoji in terminals, even when isolated during streaming.
	// Keep width conservative (2) to avoid terminal auto-wrap drift artifacts.
	if (cp >= 0x1f1e6 && cp <= 0x1f1ff) {
		return 2;
	}

	let width = eastAsianWidth(cp);

	// Intl.Segmenter can group multiple terminal-spacing code points into one
	// grapheme. Count trailing visible code points that terminals may allocate
	// cells for: Indic consonants after marks, halfwidth/fullwidth forms, and
	// Thai/Lao AM vowels.
	let followsMark = false;
	let index = cp > 0xffff ? 2 : 1;
	while (index < base.length) {
		const c = base.codePointAt(index);
		if (c === undefined) break;
		const charLength = c > 0xffff ? 2 : 1;
		const char = base.slice(index, index + charLength);
		index += charLength;
		if (terminalSpacingMarkRegex.test(char)) {
			width += 1;
			followsMark = false;
		} else if (markCharRegex.test(char)) {
			followsMark = true;
		} else if (!nonPrintingCharRegex.test(char)) {
			if (followsMark || (c >= 0xff00 && c <= 0xffef)) {
				// halfwidth + fullwidth forms
				width += eastAsianWidth(c);
			} else if (c === 0x0e33 || c === 0x0eb3) {
				width += 1;
			}
			followsMark = false;
		}
	}

	return width;
}

/** Visible width of ANSI- and tab-normalized text. */
function textWidth(clean: string): number {
	if (!GRAPHEME_JOINING_REGEX.test(clean)) return plainTextWidth(clean, 0, clean.length);
	const windows = graphemeWindows(clean);
	// One Intl.Segmenter range per string keeps ICU break-iterator clones (and their dirty malloc pages) to one call.
	const start = windows[0];
	const end = windows[windows.length - 1];
	return (
		plainTextWidth(clean, 0, start) + segmentRangeWidth(clean, start, end) + plainTextWidth(clean, end, clean.length)
	);
}

function segmentRangeWidth(text: string, start: number, end: number): number {
	let width = 0;
	for (const { segment } of graphemeSegmenter.segment(text.slice(start, end))) width += graphemeWidth(segment);
	return width;
}

/** Width of a range that holds no code point able to join a neighbour, so each code point is one cluster. */
function plainTextWidth(text: string, start: number, end: number): number {
	let width = 0;
	let i = start;
	while (i < end) {
		const unit = text.charCodeAt(i);
		if (unit >= 0x20 && unit <= 0x7e) {
			width++;
			i++;
			continue;
		}
		if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < end) {
			const low = text.charCodeAt(i + 1);
			if (low >= 0xdc00 && low <= 0xdfff) {
				const code = (unit - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
				width += codePointWidthAt(code, text, i, 2);
				i += 2;
				continue;
			}
		}
		width += codePointWidthAt(unit, text, i, 1);
		i++;
	}
	return width;
}

/**
 * Calculate the visible width of a string in terminal columns.
 */
export function visibleWidth(str: string): number {
	if (str.length === 0) {
		return 0;
	}

	// Fast path: printable ASCII, tabs, and ANSI escape sequences. Styled lines take this path, so
	// re-rendering after a theme change does not run grapheme segmentation on every line.
	const asciiWidth = asciiVisibleWidth(str);
	if (asciiWidth !== -1) {
		return asciiWidth;
	}

	// Check cache
	const cacheable = str.length <= WIDTH_CACHE_MAX_KEY_LENGTH;
	if (cacheable) {
		const cachedCurrent = widthCacheCurrent.get(str);
		if (cachedCurrent !== undefined) {
			widthCacheHits++;
			return cachedCurrent;
		}
		const cachedPrevious = widthCachePrevious.get(str);
		if (cachedPrevious !== undefined) {
			widthCacheHits++;
			setWidthCache(str, cachedPrevious);
			return cachedPrevious;
		}
		widthCacheMisses++;
	}

	// Normalize: tabs to 3 spaces, strip ANSI escape codes
	let clean = str;
	if (str.includes("\t")) {
		clean = clean.replace(/\t/g, "   ");
	}
	let escapeIndex = clean.indexOf("\x1b");
	if (escapeIndex !== -1) {
		// Strip supported ANSI/OSC/APC escape sequences in one pass.
		// This covers CSI styling/cursor codes, OSC hyperlinks and prompt markers,
		// and APC sequences like CURSOR_MARKER.
		let stripped = "";
		let copyFrom = 0;
		while (escapeIndex !== -1) {
			const length = ansiCodeLength(clean, escapeIndex);
			if (length > 0) {
				stripped += clean.slice(copyFrom, escapeIndex);
				escapeIndex += length;
				copyFrom = escapeIndex;
			} else {
				escapeIndex++;
			}
			escapeIndex = clean.indexOf("\x1b", escapeIndex);
		}
		clean = stripped + clean.slice(copyFrom);
	}

	// Calculate width
	const width = textWidth(clean);

	// Cache result
	if (cacheable) setWidthCache(str, width);

	return width;
}

/** Remove ANSI, OSC, and APC control sequences while preserving visible text. */
export function stripTerminalSequences(str: string): string {
	if (!str.includes("\x1b")) return str;
	let result = "";
	let i = 0;
	while (i < str.length) {
		const ansi = extractAnsiCode(str, i);
		if (ansi) {
			i += ansi.length;
			continue;
		}
		result += str[i];
		i++;
	}
	return result;
}

interface GraphemeCellRange {
	start: number;
	end: number;
}

/** Return the terminal-cell range occupied by the grapheme at a visible column. */
export function getGraphemeCellRange(line: string, column: number): GraphemeCellRange | undefined {
	let currentCol = 0;
	let i = 0;
	while (i < line.length) {
		const ansi = extractAnsiCode(line, i);
		if (ansi) {
			i += ansi.length;
			continue;
		}
		let textEnd = i;
		while (textEnd < line.length && !extractAnsiCode(line, textEnd)) textEnd++;
		for (const segment of graphemeSegments(line.slice(i, textEnd))) {
			const width = graphemeWidth(segment);
			if (width > 0 && column >= currentCol && column < currentCol + width) {
				return { start: currentCol, end: currentCol + width };
			}
			currentCol += width;
		}
		i = textEnd;
	}
	return undefined;
}

/** Return the OSC 8 hyperlink covering a visible terminal column. */
export function getOsc8LinkAtColumn(line: string, column: number): string | undefined {
	let activeUrl: string | undefined;
	let currentCol = 0;
	let i = 0;
	while (i < line.length) {
		const ansi = extractAnsiCode(line, i);
		if (ansi) {
			const hyperlink = /^\x1b\]8;[^;]*;([^\x07\x1b]*)(?:\x07|\x1b\\)$/.exec(ansi.code);
			if (hyperlink) activeUrl = hyperlink[1] || undefined;
			i += ansi.length;
			continue;
		}
		let textEnd = i;
		while (textEnd < line.length && !extractAnsiCode(line, textEnd)) textEnd++;
		for (const segment of graphemeSegments(line.slice(i, textEnd))) {
			const width = segment === "\t" ? 3 : graphemeWidth(segment);
			if (column >= currentCol && column < currentCol + width) return activeUrl;
			currentCol += width;
		}
		i = textEnd;
	}
	return undefined;
}

/**
 * Normalize text for terminal output without changing logical editor content.
 * Some terminals render precomposed Thai/Lao AM vowels inconsistently during
 * differential repaint. Their compatibility decompositions have the same cell
 * width but avoid stale-cell artifacts in terminal renderers. Visible tabs are
 * expanded to the fixed width used by layout so terminal tab stops cannot wrap
 * a logical line, while tabs inside terminal string sequences stay untouched.
 */
const THAI_LAO_AM_REGEX = /[\u0e33\u0eb3]/;
const THAI_LAO_AM_GLOBAL_REGEX = /[\u0e33\u0eb3]/g;
const ADJACENT_SGR_RUN_REGEX = /(?:\x1b\[[0-9;]*m){2,}/g;
const SGR_IN_RUN_REGEX = /\x1b\[([0-9;]*)m/g;

export function normalizeTerminalOutput(str: string): string {
	let normalized = str;
	if (THAI_LAO_AM_REGEX.test(normalized)) {
		normalized = normalized.replace(THAI_LAO_AM_GLOBAL_REGEX, (char) =>
			char === "\u0e33" ? "\u0e4d\u0e32" : "\u0ecd\u0eb2",
		);
	}
	if (!normalized.includes("\t")) return normalized;

	let result = "";
	let i = 0;
	while (i < normalized.length) {
		const ansi = extractAnsiCode(normalized, i);
		if (ansi) {
			result += ansi.code;
			i += ansi.length;
			continue;
		}
		result += normalized[i] === "\t" ? "   " : normalized[i];
		i++;
	}
	return result;
}

export function coalesceAdjacentSgr(line: string): string {
	if (!line.includes("\x1b[")) {
		return line;
	}

	return line.replace(ADJACENT_SGR_RUN_REGEX, (run) => {
		const params: string[] = [];
		for (const match of run.matchAll(SGR_IN_RUN_REGEX)) {
			params.push(match[1] === "" ? "0" : (match[1] ?? "0"));
		}
		return `\x1b[${params.join(";")}m`;
	});
}

/**
 * Extract ANSI escape sequences from a string at the given position.
 */
export function extractAnsiCode(str: string, pos: number): { code: string; length: number } | null {
	const length = ansiCodeLength(str, pos);
	return length > 0 ? { code: str.substring(pos, pos + length), length } : null;
}

/**
 * Width of a string made of printable ASCII, tabs, and ANSI escape sequences, or -1 if it contains
 * anything else. Matches `visibleWidth` for those strings without allocating.
 */
function asciiVisibleWidth(str: string): number {
	let width = 0;
	let i = 0;
	while (i < str.length) {
		const code = str.charCodeAt(i);
		if (code >= 0x20 && code <= 0x7e) {
			width++;
			i++;
		} else if (code === 0x09) {
			width += 3;
			i++;
		} else if (code === 0x1b) {
			const length = ansiCodeLength(str, i);
			if (length === 0) return -1;
			i += length;
		} else {
			return -1;
		}
	}
	return width;
}

/** Length of the ANSI/OSC/APC escape sequence starting at `pos`, or 0 if there is none. */
function ansiCodeLength(str: string, pos: number): number {
	if (pos >= str.length || str.charCodeAt(pos) !== 0x1b) return 0;

	const next = str[pos + 1];

	// CSI sequence: ESC [ ... m/G/K/H/J
	if (next === "[") {
		for (let j = pos + 2; j < str.length; j++) {
			const c = str.charCodeAt(j);
			// m, G, K, H, J
			if (c === 0x6d || c === 0x47 || c === 0x4b || c === 0x48 || c === 0x4a) return j + 1 - pos;
		}
		return 0;
	}

	// DCS sequence: ESC P ... ST (ESC \)
	// Used for tmux passthrough (ESC P tmux; ... ESC \) whose payload doubles
	// every ESC; skip doubled-ESC pairs so an escaped ST inside the payload
	// does not terminate the outer sequence early.
	if (next === "P") {
		let j = pos + 2;
		while (j < str.length) {
			if (str.charCodeAt(j) === 0x1b) {
				if (str[j + 1] === "\\") return j + 2 - pos;
				if (str.charCodeAt(j + 1) === 0x1b) {
					j += 2;
					continue;
				}
			}
			j++;
		}
		return 0;
	}

	// OSC sequence: ESC ] ... BEL or ESC ] ... ST (ESC \)
	// Used for hyperlinks (OSC 8), window titles, etc.
	// APC sequence: ESC _ ... BEL or ESC _ ... ST (ESC \)
	// Used for cursor marker and application-specific commands
	if (next === "]" || next === "_") {
		for (let j = pos + 2; j < str.length; j++) {
			const c = str.charCodeAt(j);
			if (c === 0x07) return j + 1 - pos;
			if (c === 0x1b && str[j + 1] === "\\") return j + 2 - pos;
		}
		return 0;
	}

	return 0;
}

type Osc8Terminator = "\x07" | "\x1b\\";

interface ActiveHyperlink {
	params: string;
	url: string;
	terminator: Osc8Terminator;
}

function parseOsc8Hyperlink(ansiCode: string): ActiveHyperlink | null | undefined {
	if (!ansiCode.startsWith("\x1b]8;")) {
		return undefined;
	}

	const terminator: Osc8Terminator = ansiCode.endsWith("\x07") ? "\x07" : "\x1b\\";
	const body = ansiCode.slice(4, terminator === "\x07" ? -1 : -2);
	const separatorIndex = body.indexOf(";");
	if (separatorIndex === -1) {
		return undefined;
	}

	const params = body.slice(0, separatorIndex);
	const url = body.slice(separatorIndex + 1);
	if (!url) {
		return null;
	}
	return { params, url, terminator };
}

function formatOsc8Hyperlink(hyperlink: ActiveHyperlink): string {
	return `\x1b]8;${hyperlink.params};${hyperlink.url}${hyperlink.terminator}`;
}

function formatOsc8Close(terminator: Osc8Terminator): string {
	return `\x1b]8;;${terminator}`;
}

function getActiveOsc8Close(prefix: string): string {
	if (!prefix.includes("\x1b]8;")) {
		return "";
	}

	let activeHyperlink: ActiveHyperlink | null = null;
	let i = 0;
	while (i < prefix.length) {
		const ansi = extractAnsiCode(prefix, i);
		if (ansi) {
			const hyperlink = parseOsc8Hyperlink(ansi.code);
			if (hyperlink !== undefined) {
				activeHyperlink = hyperlink;
			}
			i += ansi.length;
		} else {
			i++;
		}
	}
	return activeHyperlink ? formatOsc8Close(activeHyperlink.terminator) : "";
}

/**
 * Track active ANSI SGR codes to preserve styling across line breaks.
 */
class AnsiCodeTracker {
	// Track individual attributes separately so we can reset them specifically
	private bold = false;
	private dim = false;
	private italic = false;
	private underline = false;
	private blink = false;
	private inverse = false;
	private hidden = false;
	private strikethrough = false;
	private fgColor: string | null = null; // Stores the full code like "31" or "38;5;240"
	private bgColor: string | null = null; // Stores the full code like "41" or "48;5;240"
	private activeHyperlink: ActiveHyperlink | null = null;
	private activeCodes: string | null = null;

	process(ansiCode: string): void {
		// OSC 8 hyperlink: \x1b]8;;<url>\x1b\\ (open) or \x1b]8;;\x1b\\ (close).
		// Preserve the original terminator because some terminals only make BEL-terminated
		// links clickable. OAuth login URLs use BEL, so reopening wrapped lines with ST
		// made only the first physical line clickable in those terminals.
		const hyperlink = parseOsc8Hyperlink(ansiCode);
		if (hyperlink !== undefined) {
			this.activeHyperlink = hyperlink;
			this.activeCodes = null;
			return;
		}

		if (!ansiCode.endsWith("m")) {
			return;
		}

		// Extract the parameters between \x1b[ and m
		const params = extractSgrParams(ansiCode);
		if (params === null) return;

		this.activeCodes = null;
		if (params === "" || params === "0") {
			// Full reset
			this.reset();
			return;
		}

		// Parse parameters (can be semicolon-separated)
		const parts = params.split(";");
		let i = 0;
		while (i < parts.length) {
			const code = Number.parseInt(parts[i], 10);

			// Handle 256-color and RGB codes which consume multiple parameters
			if (code === 38 || code === 48) {
				// 38;5;N (256 color fg) or 38;2;R;G;B (RGB fg)
				// 48;5;N (256 color bg) or 48;2;R;G;B (RGB bg)
				if (parts[i + 1] === "5" && parts[i + 2] !== undefined) {
					// 256 color: 38;5;N or 48;5;N
					const colorCode = `${parts[i]};${parts[i + 1]};${parts[i + 2]}`;
					if (code === 38) {
						this.fgColor = colorCode;
					} else {
						this.bgColor = colorCode;
					}
					i += 3;
					continue;
				} else if (parts[i + 1] === "2" && parts[i + 4] !== undefined) {
					// RGB color: 38;2;R;G;B or 48;2;R;G;B
					const colorCode = `${parts[i]};${parts[i + 1]};${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`;
					if (code === 38) {
						this.fgColor = colorCode;
					} else {
						this.bgColor = colorCode;
					}
					i += 5;
					continue;
				}
			}

			// Standard SGR codes
			switch (code) {
				case 0:
					this.reset();
					break;
				case 1:
					this.bold = true;
					break;
				case 2:
					this.dim = true;
					break;
				case 3:
					this.italic = true;
					break;
				case 4:
					this.underline = true;
					break;
				case 5:
					this.blink = true;
					break;
				case 7:
					this.inverse = true;
					break;
				case 8:
					this.hidden = true;
					break;
				case 9:
					this.strikethrough = true;
					break;
				case 21:
					this.bold = false;
					break; // Some terminals
				case 22:
					this.bold = false;
					this.dim = false;
					break;
				case 23:
					this.italic = false;
					break;
				case 24:
					this.underline = false;
					break;
				case 25:
					this.blink = false;
					break;
				case 27:
					this.inverse = false;
					break;
				case 28:
					this.hidden = false;
					break;
				case 29:
					this.strikethrough = false;
					break;
				case 39:
					this.fgColor = null;
					break; // Default fg
				case 49:
					this.bgColor = null;
					break; // Default bg
				default:
					// Standard foreground colors 30-37, 90-97
					if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
						this.fgColor = String(code);
					}
					// Standard background colors 40-47, 100-107
					else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
						this.bgColor = String(code);
					}
					break;
			}
			i++;
		}
	}

	private reset(): void {
		this.activeCodes = null;
		this.bold = false;
		this.dim = false;
		this.italic = false;
		this.underline = false;
		this.blink = false;
		this.inverse = false;
		this.hidden = false;
		this.strikethrough = false;
		this.fgColor = null;
		this.bgColor = null;
		// SGR reset does not affect OSC 8 hyperlink state
	}

	/** Clear all state for reuse. */
	clear(): void {
		this.reset();
		this.activeHyperlink = null;
	}

	getActiveCodes(): string {
		if (this.activeCodes !== null) return this.activeCodes;
		const codes: string[] = [];
		if (this.bold) codes.push("1");
		if (this.dim) codes.push("2");
		if (this.italic) codes.push("3");
		if (this.underline) codes.push("4");
		if (this.blink) codes.push("5");
		if (this.inverse) codes.push("7");
		if (this.hidden) codes.push("8");
		if (this.strikethrough) codes.push("9");
		if (this.fgColor) codes.push(this.fgColor);
		if (this.bgColor) codes.push(this.bgColor);

		let result = codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
		if (this.activeHyperlink) {
			result += formatOsc8Hyperlink(this.activeHyperlink);
		}
		this.activeCodes = result;
		return result;
	}

	getActiveBackgroundCode(): string {
		return this.bgColor ? `\x1b[${this.bgColor}m` : "";
	}

	hasActiveCodes(): boolean {
		return (
			this.bold ||
			this.dim ||
			this.italic ||
			this.underline ||
			this.blink ||
			this.inverse ||
			this.hidden ||
			this.strikethrough ||
			this.fgColor !== null ||
			this.bgColor !== null ||
			this.activeHyperlink !== null
		);
	}

	/**
	 * Get reset codes for attributes that need to be turned off at line end.
	 * Underline must be closed to prevent bleeding into padding.
	 * Active OSC 8 hyperlinks must be closed and re-opened on the next line.
	 * Returns empty string if no attributes need closing.
	 */
	getLineEndReset(): string {
		let result = "";
		if (this.underline) {
			result += "\x1b[24m"; // Underline off only
		}
		if (this.activeHyperlink) {
			result += formatOsc8Close(this.activeHyperlink.terminator); // Re-opened at line start via getActiveCodes()
		}
		return result;
	}
}

/** Same match as `/\x1b\[([\d;]*)m/` returns, without allocating a match array. */
function extractSgrParams(ansiCode: string): string | null {
	let search = 0;
	for (;;) {
		const esc = ansiCode.indexOf("\x1b[", search);
		if (esc === -1) return null;
		let end = esc + 2;
		while (end < ansiCode.length) {
			const c = ansiCode.charCodeAt(end);
			if (c === 0x6d) return ansiCode.slice(esc + 2, end);
			if (!((c >= 0x30 && c <= 0x39) || c === 0x3b)) break;
			end++;
		}
		search = esc + 1;
	}
}

function updateTrackerFromText(text: string, tracker: AnsiCodeTracker): void {
	let i = text.indexOf("\x1b");
	while (i !== -1) {
		const length = ansiCodeLength(text, i);
		if (length > 0) {
			tracker.process(text.substring(i, i + length));
			i += length;
		} else {
			i++;
		}
		i = text.indexOf("\x1b", i);
	}
}

/** Return only the background color active at the end of an ANSI-styled string. */
export function getActiveBackgroundAnsi(text: string): string {
	const tracker = new AnsiCodeTracker();
	updateTrackerFromText(text, tracker);
	return tracker.getActiveBackgroundCode();
}

type TokenKind = 1 | 2;
const SPACE_TOKEN: TokenKind = 1;
const WORD_TOKEN: TokenKind = 2;

interface TokenizedText {
	readonly tokens: string[];
	/** Per-token visible width, or -1 when interleaved ANSI or a tab requires measuring the token with visibleWidth. */
	readonly widths: number[];
	readonly width: number;
	readonly widthTrusted: boolean;
}

const CJK_BREAK_UNKNOWN = 0;
const CJK_BREAK_FALSE = 1;
const CJK_BREAK_TRUE = 2;
const cjkBreakCodePoints = new Uint8Array(0x10000);
const cjkBreakAstralCodePoints = new Map<number, boolean>();
const CJK_BREAK_ASTRAL_CODE_POINT_LIMIT = 1024;

function isCjkBreakCodePointAt(code: number, text: string, index: number, codeUnitLength: number): boolean {
	if (code <= 0xffff) {
		const cached = cjkBreakCodePoints[code];
		if (cached !== CJK_BREAK_UNKNOWN) return cached === CJK_BREAK_TRUE;
		const breaks = cjkBreakRegex.test(text.slice(index, index + codeUnitLength));
		cjkBreakCodePoints[code] = breaks ? CJK_BREAK_TRUE : CJK_BREAK_FALSE;
		return breaks;
	}
	const cached = cjkBreakAstralCodePoints.get(code);
	if (cached !== undefined) return cached;
	const breaks = cjkBreakRegex.test(text.slice(index, index + codeUnitLength));
	if (cjkBreakAstralCodePoints.size < CJK_BREAK_ASTRAL_CODE_POINT_LIMIT) cjkBreakAstralCodePoints.set(code, breaks);
	return breaks;
}

// A grapheme cluster can only cross an ANSI boundary when the code points on either side can join a neighbour.
function firstCodePointJoinsNeighbour(text: string): boolean {
	const cp = text.codePointAt(0);
	if (cp === undefined) return false;
	return GRAPHEME_JOINING_REGEX.test(text.slice(0, cp > 0xffff ? 2 : 1));
}

function lastCodePointJoinsNeighbour(text: string): boolean {
	let start = text.length - 1;
	if (start < 0) return false;
	const low = text.charCodeAt(start);
	if (low >= 0xdc00 && low <= 0xdfff && start > 0) {
		const high = text.charCodeAt(start - 1);
		if (high >= 0xd800 && high <= 0xdbff) start--;
	}
	const cp = text.codePointAt(start);
	if (cp === undefined) return false;
	return GRAPHEME_JOINING_REGEX.test(text.slice(start, start + (cp > 0xffff ? 2 : 1)));
}

/**
 * Split text into words while keeping ANSI codes attached, measuring each token in the same pass.
 *
 * A token whose visible content is split by an ANSI code (or that contains a tab) gets width -1 because stripping the
 * escape or expanding the tab could change how clusters form; the caller measures those with `visibleWidth`.
 * `widthTrusted` is false when a tab or an ANSI boundary between joining code points makes the summed width differ from
 * `visibleWidth` of the line.
 */
function splitIntoTokensWithAnsi(text: string): TokenizedText {
	const tokens: string[] = [];
	const widths: number[] = [];
	let current = "";
	let currentWidth = 0;
	let currentTrusted = true;
	let currentHasVisible = false;
	let currentMidAnsi = false;
	let currentKind: TokenKind = WORD_TOKEN;
	let pendingAnsi = "";
	let lineWidth = 0;
	let widthTrusted = text.indexOf("\t") === -1;
	let hasVisibleChunk = false;
	let previousChunkJoins = false;
	let ansiSinceChunk = false;
	let i = 0;

	let runStart = -1;
	let runKind: TokenKind = WORD_TOKEN;
	let runWidth = 0;
	let runHasTab = false;

	const finishCurrent = (): void => {
		if (!current) return;
		tokens.push(current);
		widths.push(currentTrusted ? currentWidth : -1);
		current = "";
		currentWidth = 0;
		currentTrusted = true;
		currentHasVisible = false;
		currentMidAnsi = false;
	};

	const addSegment = (segment: string, segmentWidth: number, kind: TokenKind, containsTab: boolean): void => {
		if (current && currentKind !== kind) finishCurrent();
		if (pendingAnsi) {
			if (currentHasVisible) currentMidAnsi = true;
			current += pendingAnsi;
			pendingAnsi = "";
		}
		if (currentHasVisible && currentMidAnsi) currentTrusted = false;
		if (containsTab) currentTrusted = false;
		currentKind = kind;
		currentHasVisible = true;
		current += segment;
		currentWidth += segmentWidth;
		lineWidth += segmentWidth;
	};

	const pushStandaloneToken = (segment: string, segmentWidth: number): void => {
		finishCurrent();
		const token = pendingAnsi ? pendingAnsi + segment : segment;
		pendingAnsi = "";
		tokens.push(token);
		widths.push(segmentWidth);
		lineWidth += segmentWidth;
	};

	const flushRun = (runEnd: number): void => {
		if (runStart < 0) return;
		addSegment(text.slice(runStart, runEnd), runWidth, runKind, runHasTab);
		runStart = -1;
		runWidth = 0;
		runHasTab = false;
	};

	const addPlainCodePoint = (code: number, p: number, next: number): void => {
		if (code === 0x20) {
			if (runStart >= 0 && runKind !== SPACE_TOKEN) flushRun(p);
			if (runStart < 0) {
				runStart = p;
				runKind = SPACE_TOKEN;
				runWidth = 0;
				runHasTab = false;
			}
			runWidth += 1;
			return;
		}
		if (code >= 0x21 && code <= 0x7e) {
			if (runStart >= 0 && runKind !== WORD_TOKEN) flushRun(p);
			if (runStart < 0) {
				runStart = p;
				runKind = WORD_TOKEN;
				runWidth = 0;
				runHasTab = false;
			}
			runWidth += 1;
			return;
		}
		const segmentWidth = codePointWidthAt(code, text, p, next - p);
		const breaksCjk = code >= 0x80 && isCjkBreakCodePointAt(code, text, p, next - p);
		if (breaksCjk) {
			flushRun(p);
			pushStandaloneToken(text.slice(p, next), segmentWidth);
			return;
		}
		if (runStart >= 0 && runKind !== WORD_TOKEN) flushRun(p);
		if (runStart < 0) {
			runStart = p;
			runKind = WORD_TOKEN;
			runWidth = 0;
			runHasTab = false;
		}
		runWidth += segmentWidth;
		if (code === 0x09) runHasTab = true;
	};

	const processPlainRange = (rangeStart: number, rangeEnd: number): void => {
		let p = rangeStart;
		while (p < rangeEnd) {
			const unit = text.charCodeAt(p);
			let code = unit;
			let next = p + 1;
			if (unit >= 0xd800 && unit <= 0xdbff && next < rangeEnd) {
				const low = text.charCodeAt(next);
				if (low >= 0xdc00 && low <= 0xdfff) {
					code = (unit - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
					next++;
				}
			}
			addPlainCodePoint(code, p, next);
			p = next;
		}
		flushRun(rangeEnd);
	};

	const addWindowSegment = (segment: string): void => {
		const segmentWidth = graphemeWidth(segment);
		const isSpace = segment === " ";
		let breaksCjk = false;
		if (!isSpace) {
			if (segment.length === 1) {
				const unit = segment.charCodeAt(0);
				breaksCjk = unit >= 0x80 && isCjkBreakCodePointAt(unit, segment, 0, 1);
			} else {
				breaksCjk = cjkBreakRegex.test(segment);
			}
		}
		if (breaksCjk) {
			pushStandaloneToken(segment, segmentWidth);
			return;
		}
		addSegment(segment, segmentWidth, isSpace ? SPACE_TOKEN : WORD_TOKEN, segment === "\t");
	};

	while (i < text.length) {
		if (text.charCodeAt(i) === 0x1b) {
			const ansiLength = ansiCodeLength(text, i);
			if (ansiLength > 0) {
				if (hasVisibleChunk) ansiSinceChunk = true;
				pendingAnsi += text.slice(i, i + ansiLength);
				i += ansiLength;
				continue;
			}
		}

		// Visible text runs up to the next escape sequence.
		let end = text.indexOf("\x1b", i + 1);
		while (end !== -1 && ansiCodeLength(text, end) === 0) {
			end = text.indexOf("\x1b", end + 1);
		}
		if (end === -1) end = text.length;

		let ascii = true;
		for (let p = i; p < end; p++) {
			const code = text.charCodeAt(p);
			if (code < 0x20 || code > 0x7e) {
				ascii = false;
				break;
			}
		}

		if (ascii) {
			// Printable ASCII characters are single graphemes, so skip the segmenter and group runs.
			if (ansiSinceChunk && previousChunkJoins) widthTrusted = false;
			processPlainRange(i, end);
			previousChunkJoins = false;
		} else {
			const chunk = text.slice(i, end);
			const chunkHasJoining = GRAPHEME_JOINING_REGEX.test(chunk);
			if (ansiSinceChunk && (previousChunkJoins || (chunkHasJoining && firstCodePointJoinsNeighbour(chunk)))) {
				widthTrusted = false;
			}
			if (!chunkHasJoining) {
				processPlainRange(i, end);
			} else {
				const windows = graphemeWindows(chunk);
				let cursor = 0;
				for (let w = 0; w < windows.length; w += 2) {
					const windowStart = windows[w];
					const windowEnd = windows[w + 1];
					if (cursor < windowStart) processPlainRange(i + cursor, i + windowStart);
					for (const { segment } of graphemeSegmenter.segment(chunk.slice(windowStart, windowEnd))) {
						addWindowSegment(segment);
					}
					cursor = windowEnd;
				}
				if (cursor < chunk.length) processPlainRange(i + cursor, end);
			}
			previousChunkJoins = chunkHasJoining && lastCodePointJoinsNeighbour(chunk);
		}

		hasVisibleChunk = true;
		ansiSinceChunk = false;
		i = end;
	}

	// Handle any remaining pending ANSI codes (attach to last token)
	if (pendingAnsi) {
		if (current) {
			current += pendingAnsi;
		} else if (tokens.length > 0) {
			tokens[tokens.length - 1] += pendingAnsi;
		} else {
			current = pendingAnsi;
		}
	}

	if (current) {
		tokens.push(current);
		widths.push(currentTrusted ? currentWidth : -1);
	}

	return { tokens, widths, width: lineWidth, widthTrusted };
}

/**
 * Wrap text with ANSI codes preserved.
 *
 * ONLY does word wrapping - NO padding, NO background colors.
 * Returns lines where each line is <= width visible chars.
 * Active ANSI codes are preserved across line breaks.
 *
 * @param text - Text to wrap (may contain ANSI codes and newlines)
 * @param width - Maximum visible width per line
 * @returns Array of wrapped lines (NOT padded to width)
 */
/**
 * Flatten cached lines. V8 keeps a string built by concatenation as a tree of its parts until something reads it
 * whole, and a cached line kept as such a tree retains several times its own size. Converting a string to a number
 * reads it whole, so V8 flattens it in place; the strings' values do not change.
 */
export function flattenLines(lines: readonly string[]): void {
	for (const line of lines) Number(line);
}

/**
 * The lines of `text` as {@link wrapTextWithAnsi} wraps them, one at a time: each after the first starts with the ANSI
 * codes still active at the end of the lines before it. `wrapTextWithAnsi(line, width)` of each is that line's part of
 * `wrapTextWithAnsi(text, width)`.
 */
export function splitLinesWithAnsi(text: string): string[] {
	const lines = text.split(/\r\n|\r|\n/);
	if (lines.length === 1) return lines;
	const tracker = new AnsiCodeTracker();
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		if (index > 0) lines[index] = tracker.getActiveCodes() + line;
		updateTrackerFromText(line, tracker);
	}
	return lines;
}

/** onLine receives each output line's consumed UTF-16 interval in the ANSI-stripped input. */
export function wrapTextWithAnsi(text: string, width: number, onLine?: (start: number, end: number) => void): string[] {
	if (!text) {
		onLine?.(0, 0);
		return [""];
	}
	if (text.indexOf("\n") === -1 && text.indexOf("\r") === -1) {
		return wrapSingleLine(text, width, onLine);
	}

	// Handle newlines by processing each line separately
	// Track ANSI state across lines so styles carry over after literal newlines
	const inputLines = text.split(/\r\n|\r|\n/);
	const result: string[] = [];
	const tracker = new AnsiCodeTracker();
	let sourceOffset = 0;
	const separators = onLine ? (text.match(/\r\n|\r|\n/g) ?? []) : [];

	for (let index = 0; index < inputLines.length; index++) {
		const inputLine = inputLines[index];
		// Prepend active ANSI codes from previous lines (except for first line)
		const prefix = result.length > 0 ? tracker.getActiveCodes() : "";
		const wrappedLines = wrapSingleLine(
			prefix + inputLine,
			width,
			onLine && ((start, end) => onLine(sourceOffset + start, sourceOffset + end)),
		);
		for (const wrappedLine of wrappedLines) {
			result.push(wrappedLine);
		}
		// Update tracker with codes from this line for next iteration
		updateTrackerFromText(inputLine, tracker);
		if (onLine) sourceOffset += stripTerminalSequences(inputLine).length + (separators[index]?.length ?? 0);
	}

	return result.length > 0 ? result : [""];
}

function wrapSingleLine(line: string, width: number, onLine?: (start: number, end: number) => void): string[] {
	if (!line) {
		onLine?.(0, 0);
		return [""];
	}

	// Every non-tab code point is at most two columns wide, so half the width in UTF-16 units always fits.
	if (line.indexOf("\t") === -1 && line.length * 2 <= width) {
		onLine?.(0, stripTerminalSequences(line).length);
		return [line];
	}
	if (isPrintableAscii(line) && line.length <= width) {
		onLine?.(0, line.length);
		return [line];
	}

	const tokenized = splitIntoTokensWithAnsi(line);
	if (tokenized.widthTrusted) {
		if (tokenized.width <= width) {
			onLine?.(0, stripTerminalSequences(line).length);
			return [line];
		}
	} else if (visibleWidth(line) <= width) {
		onLine?.(0, stripTerminalSequences(line).length);
		return [line];
	}

	const wrapped: string[] = [];
	const tracker = new AnsiCodeTracker();
	const tokens = tokenized.tokens;
	const widths = tokenized.widths;
	const lineHasAnsi = line.indexOf("\x1b") !== -1;

	let currentLine = "";
	let currentVisibleLength = 0;
	let sourceOffset = 0;
	let lineStart = 0;
	const emit = (text: string): void => {
		onLine?.(lineStart, lineStart + stripTerminalSequences(text.trimEnd()).length);
	};

	let tokenIndex = 0;
	for (const token of tokens) {
		const tokenStart = sourceOffset;
		if (onLine) sourceOffset += stripTerminalSequences(token).length;
		const measuredWidth = widths[tokenIndex];
		tokenIndex++;
		const tokenVisibleLength = measuredWidth >= 0 ? measuredWidth : visibleWidth(token);
		const isWhitespace = isTrimWhitespaceOnly(token);

		// Token itself is too long - break it character by character
		if (tokenVisibleLength > width && !isWhitespace) {
			if (currentLine) {
				// Add specific reset for underline only (preserves background)
				const lineEndReset = tracker.getLineEndReset();
				if (lineEndReset) {
					currentLine += lineEndReset;
				}
				currentLine = currentLine.trimEnd();
				wrapped.push(currentLine);
				emit(currentLine);
				currentLine = "";
				currentVisibleLength = 0;
			}

			// Break long token - breakLongWord handles its own resets
			const broken = breakLongWord(
				token,
				width,
				tracker,
				onLine &&
					((start, end) => {
						onLine(tokenStart + start, tokenStart + end);
					}),
			);
			// The final fragment remains in currentLine and is emitted with the next token.
			if (onLine) lineStart = sourceOffset - stripTerminalSequences(broken[broken.length - 1]).length;
			for (let i = 0; i < broken.length - 1; i++) {
				wrapped.push(broken[i].trimEnd());
			}
			currentLine = broken[broken.length - 1];
			currentVisibleLength = visibleWidth(currentLine);
			continue;
		}

		// Check if adding this token would exceed width
		const totalNeeded = currentVisibleLength + tokenVisibleLength;

		if (totalNeeded > width && currentVisibleLength > 0) {
			// Trim trailing whitespace, then add underline reset (not full reset, to preserve background)
			let lineToWrap = currentLine.trimEnd();
			const lineEndReset = tracker.getLineEndReset();
			if (lineEndReset) {
				lineToWrap += lineEndReset;
			}
			wrapped.push(lineToWrap);
			emit(lineToWrap);
			if (isWhitespace) {
				// Don't start new line with whitespace
				currentLine = tracker.getActiveCodes();
				currentVisibleLength = 0;
				lineStart = sourceOffset;
			} else {
				currentLine = tracker.getActiveCodes() + token;
				currentVisibleLength = tokenVisibleLength;
				lineStart = tokenStart;
			}
		} else {
			// Add to current line
			currentLine += token;
			currentVisibleLength += tokenVisibleLength;
		}

		if (lineHasAnsi) updateTrackerFromText(token, tracker);
	}

	if (currentLine) {
		// No reset at end of final line - let caller handle it
		wrapped.push(currentLine.trimEnd());
		emit(currentLine);
	}

	// Trailing whitespace can cause lines to exceed the requested width
	if (wrapped.length === 0) return [""];
	return wrapped;
}

export const PUNCTUATION_REGEX = /[(){}[\]<>.,;:'"!?+\-=*/\\|&%^$#@~`]/;

/**
 * Check if a character is whitespace.
 */
export function isWhitespaceChar(char: string): boolean {
	return /\s/.test(char);
}

function breakLongWord(
	word: string,
	width: number,
	tracker: AnsiCodeTracker,
	onLine?: (start: number, end: number) => void,
): string[] {
	const lines: string[] = [];
	let currentLine = tracker.getActiveCodes();
	let currentWidth = 0;
	let sourceOffset = 0;
	let lineStart = 0;

	const addGrapheme = (grapheme: string): void => {
		// Skip empty graphemes to avoid issues with string-width calculation
		if (!grapheme) return;

		const graphemeWidth = visibleWidth(grapheme);

		if (currentWidth + graphemeWidth > width) {
			// Add specific reset for underline only (preserves background)
			const lineEndReset = tracker.getLineEndReset();
			if (lineEndReset) {
				currentLine += lineEndReset;
			}
			lines.push(currentLine);
			onLine?.(lineStart, sourceOffset);
			lineStart = sourceOffset;
			currentLine = tracker.getActiveCodes();
			currentWidth = 0;
		}

		currentLine += grapheme;
		currentWidth += graphemeWidth;
		sourceOffset += grapheme.length;
	};

	let i = 0;
	while (i < word.length) {
		if (word.charCodeAt(i) === 0x1b) {
			const ansiLength = ansiCodeLength(word, i);
			if (ansiLength > 0) {
				// ANSI codes are not graphemes, so they attach without consuming width.
				const code = word.slice(i, i + ansiLength);
				currentLine += code;
				tracker.process(code);
				i += ansiLength;
				continue;
			}
		}

		// Find the next ANSI code or end of string
		let end = word.indexOf("\x1b", i + 1);
		while (end !== -1 && ansiCodeLength(word, end) === 0) {
			end = word.indexOf("\x1b", end + 1);
		}
		if (end === -1) end = word.length;

		// Segment this non-ANSI portion into graphemes
		for (const segment of graphemeSegments(word.slice(i, end))) {
			addGrapheme(segment);
		}
		i = end;
	}

	if (currentLine) {
		// No reset at end of final segment - caller handles continuation
		lines.push(currentLine);
	}

	return lines.length > 0 ? lines : [""];
}

function sgrLeavesDefaultBackground(params: string): boolean {
	if (params === "") {
		return true;
	}

	const parts = params.split(";");
	let backgroundIsDefault = false;
	let index = 0;
	while (index < parts.length) {
		const part = parts[index] ?? "";
		const code = part === "" ? 0 : Number.parseInt(part, 10);
		if (Number.isNaN(code)) {
			index++;
			continue;
		}
		if (code === 0 || code === 49) {
			backgroundIsDefault = true;
			index++;
			continue;
		}
		if ((code === 38 || code === 48) && parts[index + 1] === "5" && parts[index + 2] !== undefined) {
			if (code === 48) {
				backgroundIsDefault = false;
			}
			index += 3;
			continue;
		}
		if ((code === 38 || code === 48) && parts[index + 1] === "2" && parts[index + 4] !== undefined) {
			if (code === 48) {
				backgroundIsDefault = false;
			}
			index += 5;
			continue;
		}
		if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
			backgroundIsDefault = false;
		}
		index++;
	}
	return backgroundIsDefault;
}

/**
 * Apply background color to a line, padding to full width.
 *
 * @param line - Line of text (may contain ANSI codes)
 * @param width - Total width to pad to
 * @param bgFn - Background color function
 * @returns Line with background applied and padded to width
 */
export function applyBackgroundToLine(line: string, width: number, bgFn: (text: string) => string): string {
	// Calculate padding needed
	const visibleLen = visibleWidth(line);
	const paddingNeeded = Math.max(0, width - visibleLen);
	const padding = " ".repeat(paddingNeeded);

	// Apply background to content + padding
	const withPadding = line + padding;
	const marker = "\x1fpi-bg-marker\x1f";
	const wrappedMarker = bgFn(marker);
	const markerIndex = wrappedMarker.indexOf(marker);
	if (markerIndex === -1) {
		return bgFn(withPadding);
	}

	const bgStart = wrappedMarker.slice(0, markerIndex);
	const bgEnd = wrappedMarker.slice(markerIndex + marker.length);
	const restoredLine = line.replace(/\x1b\[([0-9;]*)m/g, (sequence: string, params: string) => {
		if (sgrLeavesDefaultBackground(params)) {
			return `${sequence}${bgStart}`;
		}
		return sequence;
	});
	const tracker = new AnsiCodeTracker();
	updateTrackerFromText(line, tracker);
	const restored =
		paddingNeeded > 0 && tracker.hasActiveCodes()
			? `${restoredLine}\x1b[0m${tracker.getLineEndReset()}${bgStart}${padding}`
			: restoredLine + padding;
	return `${bgStart}${restored}${bgEnd}`;
}

/**
 * Truncate text to fit within a maximum visible width, adding ellipsis if needed.
 * Optionally pad with spaces to reach exactly maxWidth.
 * Properly handles ANSI escape codes (they don't count toward width).
 *
 * @param text - Text to truncate (may contain ANSI codes)
 * @param maxWidth - Maximum visible width
 * @param ellipsis - Ellipsis string to append when truncating (default: "...")
 * @param pad - If true, pad result with spaces to exactly maxWidth (default: false)
 * @returns Truncated text, optionally padded to exactly maxWidth
 */
export function truncateToWidth(
	text: string,
	maxWidth: number,
	ellipsis: string = "...",
	pad: boolean = false,
): string {
	if (maxWidth <= 0) {
		return "";
	}

	if (text.length === 0) {
		return pad ? " ".repeat(maxWidth) : "";
	}

	const ellipsisWidth = visibleWidth(ellipsis);
	if (ellipsisWidth >= maxWidth) {
		const textWidth = visibleWidth(text);
		if (textWidth <= maxWidth) {
			return pad ? text + " ".repeat(maxWidth - textWidth) : text;
		}

		const clippedEllipsis = truncateFragmentToWidth(ellipsis, maxWidth);
		if (clippedEllipsis.width === 0) {
			return pad ? " ".repeat(maxWidth) : "";
		}
		return finalizeTruncatedResult("", 0, clippedEllipsis.text, clippedEllipsis.width, maxWidth, pad);
	}

	if (isPrintableAscii(text)) {
		if (text.length <= maxWidth) {
			return pad ? text + " ".repeat(maxWidth - text.length) : text;
		}
		const targetWidth = maxWidth - ellipsisWidth;
		return finalizeTruncatedResult(text.slice(0, targetWidth), targetWidth, ellipsis, ellipsisWidth, maxWidth, pad);
	}

	const targetWidth = maxWidth - ellipsisWidth;
	let result = "";
	let pendingAnsi = "";
	let visibleSoFar = 0;
	let keptWidth = 0;
	let keepContiguousPrefix = true;
	let overflowed = false;
	let exhaustedInput = false;
	const hasAnsi = text.includes("\x1b");
	const hasTabs = text.includes("\t");

	if (!hasAnsi && !hasTabs) {
		for (const segment of graphemeSegments(text)) {
			const width = graphemeWidth(segment);
			if (keepContiguousPrefix && keptWidth + width <= targetWidth) {
				result += segment;
				keptWidth += width;
			} else {
				keepContiguousPrefix = false;
			}
			visibleSoFar += width;
			if (visibleSoFar > maxWidth) {
				overflowed = true;
				break;
			}
		}
		exhaustedInput = !overflowed;
	} else {
		let i = 0;
		while (i < text.length) {
			const ansi = extractAnsiCode(text, i);
			if (ansi) {
				pendingAnsi += ansi.code;
				i += ansi.length;
				continue;
			}

			if (text[i] === "\t") {
				if (keepContiguousPrefix && keptWidth + 3 <= targetWidth) {
					if (pendingAnsi) {
						result += pendingAnsi;
						pendingAnsi = "";
					}
					result += "\t";
					keptWidth += 3;
				} else {
					keepContiguousPrefix = false;
					pendingAnsi = "";
				}
				visibleSoFar += 3;
				if (visibleSoFar > maxWidth) {
					overflowed = true;
					break;
				}
				i++;
				continue;
			}

			let end = i;
			while (end < text.length && text[end] !== "\t") {
				const nextAnsi = extractAnsiCode(text, end);
				if (nextAnsi) {
					break;
				}
				end++;
			}

			for (const segment of graphemeSegments(text.slice(i, end))) {
				const width = graphemeWidth(segment);
				if (keepContiguousPrefix && keptWidth + width <= targetWidth) {
					if (pendingAnsi) {
						result += pendingAnsi;
						pendingAnsi = "";
					}
					result += segment;
					keptWidth += width;
				} else {
					keepContiguousPrefix = false;
					pendingAnsi = "";
				}

				visibleSoFar += width;
				if (visibleSoFar > maxWidth) {
					overflowed = true;
					break;
				}
			}
			if (overflowed) {
				break;
			}
			i = end;
		}
		exhaustedInput = i >= text.length;
	}

	if (!overflowed && exhaustedInput) {
		return pad ? text + " ".repeat(Math.max(0, maxWidth - visibleSoFar)) : text;
	}

	return finalizeTruncatedResult(result, keptWidth, ellipsis, ellipsisWidth, maxWidth, pad);
}

/**
 * Extract a range of visible columns from a line. Handles ANSI codes and wide chars.
 * @param strict - If true, exclude wide chars at boundary that would extend past the range
 */
export function sliceByColumn(line: string, startCol: number, length: number, strict = false): string {
	return sliceWithWidth(line, startCol, length, strict).text;
}

/** Like sliceByColumn but also returns the actual visible width of the result. */
export function sliceWithWidth(
	line: string,
	startCol: number,
	length: number,
	strict = false,
): { text: string; width: number } {
	if (length <= 0) return { text: "", width: 0 };
	const endCol = startCol + length;
	let result = "",
		resultWidth = 0,
		currentCol = 0,
		i = 0,
		pendingAnsi = "";

	while (i < line.length) {
		const ansi = extractAnsiCode(line, i);
		if (ansi) {
			if (currentCol >= startCol && currentCol < endCol) {
				// Keep original order: codes from before the range must precede codes at the boundary
				result += pendingAnsi + ansi.code;
				pendingAnsi = "";
			} else if (currentCol < startCol) pendingAnsi += ansi.code;
			i += ansi.length;
			continue;
		}

		let textEnd = i;
		while (textEnd < line.length && !extractAnsiCode(line, textEnd)) textEnd++;

		for (const segment of graphemeSegments(line.slice(i, textEnd))) {
			const w = graphemeWidth(segment);
			const inRange = currentCol >= startCol && currentCol < endCol;
			const fits = !strict || currentCol + w <= endCol;
			if (inRange && fits) {
				if (pendingAnsi) {
					result += pendingAnsi;
					pendingAnsi = "";
				}
				result += segment;
				resultWidth += w;
			}
			currentCol += w;
			if (currentCol >= endCol) break;
		}
		i = textEnd;
		if (currentCol >= endCol) break;
	}
	return { text: result, width: resultWidth };
}

// Pooled tracker instance for extractSegments (avoids allocation per call)
const pooledStyleTracker = new AnsiCodeTracker();

/**
 * Extract "before" and "after" segments from a line in a single pass.
 * Used for overlay compositing where we need content before and after the overlay region.
 * Preserves styling from before the overlay that should affect content after it.
 */
export function extractSegments(
	line: string,
	beforeEnd: number,
	afterStart: number,
	afterLen: number,
	strictAfter = false,
): { before: string; beforeWidth: number; after: string; afterWidth: number } {
	let before = "",
		beforeWidth = 0,
		after = "",
		afterWidth = 0;
	let currentCol = 0,
		i = 0;
	let pendingAnsiBefore = "";
	let afterStarted = false;
	const afterEnd = afterStart + afterLen;

	// Track styling state so "after" inherits styling from before the overlay
	pooledStyleTracker.clear();

	while (i < line.length) {
		const ansi = extractAnsiCode(line, i);
		if (ansi) {
			// Track all SGR codes to know styling state at afterStart
			pooledStyleTracker.process(ansi.code);
			// Include ANSI codes in their respective segments
			if (currentCol < beforeEnd) {
				pendingAnsiBefore += ansi.code;
			} else if (currentCol >= afterStart && currentCol < afterEnd && afterStarted) {
				// Only include after we've started "after" (styling already prepended)
				after += ansi.code;
			}
			i += ansi.length;
			continue;
		}

		let textEnd = i;
		while (textEnd < line.length && !extractAnsiCode(line, textEnd)) textEnd++;

		for (const segment of graphemeSegments(line.slice(i, textEnd))) {
			const w = graphemeWidth(segment);

			if (currentCol < beforeEnd && currentCol + w <= beforeEnd) {
				if (pendingAnsiBefore) {
					before += pendingAnsiBefore;
					pendingAnsiBefore = "";
				}
				before += segment;
				beforeWidth += w;
			} else if (currentCol >= afterStart && currentCol < afterEnd) {
				const fits = !strictAfter || currentCol + w <= afterEnd;
				if (fits) {
					// On first "after" grapheme, prepend inherited styling from before overlay
					if (!afterStarted) {
						after += pooledStyleTracker.getActiveCodes();
						afterStarted = true;
					}
					after += segment;
					afterWidth += w;
				}
			}

			currentCol += w;
			// Early exit: done with "before" only, or done with both segments
			if (afterLen <= 0 ? currentCol >= beforeEnd : currentCol >= afterEnd) break;
		}
		i = textEnd;
		if (afterLen <= 0 ? currentCol >= beforeEnd : currentCol >= afterEnd) break;
	}

	return { before, beforeWidth, after, afterWidth };
}
