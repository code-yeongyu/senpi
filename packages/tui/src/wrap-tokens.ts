import {
	GRAPHEME_JOINING_REGEX,
	cacheCodePointWidth,
	cachedGraphemeWidth,
	cjkBreakRegex,
	firstCodePointJoinsNeighbour,
	graphemeWindows,
	isCjkBreakCodePointAt,
	lastCodePointJoinsNeighbour,
	lookupCodePointWidth,
} from "./grapheme-width-cache.ts";
import { isPrintableAsciiRange, isTrimWhitespaceRange } from "./wrap-ascii.ts";

export const TOKEN_HAS_ANSI = 1;
export const TOKEN_IS_ASCII_SPACE = 2;
export const TOKEN_HAS_NON_WHITESPACE = 4;

type TokenKind = 1 | 2;
const SPACE_TOKEN: TokenKind = 1;
const WORD_TOKEN: TokenKind = 2;

export interface TokenizedLine {
	readonly starts: readonly number[];
	readonly ends: readonly number[];
	readonly widths: readonly number[];
	readonly flags: readonly number[];
	readonly width: number;
	readonly widthTrusted: boolean;
}

export interface TokenizeDeps {
	readonly ansiCodeLength: (text: string, pos: number) => number;
	readonly segmenter: Intl.Segmenter;
	readonly measureGraphemeWidth: (segment: string) => number;
}

export function isTokenWhitespace(text: string, tokenIndex: number, tokenized: TokenizedLine): boolean {
	const flag = tokenized.flags[tokenIndex] ?? 0;
	if ((flag & TOKEN_HAS_ANSI) !== 0) return false;
	if ((flag & TOKEN_IS_ASCII_SPACE) !== 0) return true;
	if ((flag & TOKEN_HAS_NON_WHITESPACE) !== 0) return false;
	return isTrimWhitespaceRange(text, tokenized.starts[tokenIndex] ?? 0, tokenized.ends[tokenIndex] ?? 0);
}

export function tokenizeLineWithAnsi(text: string, deps: TokenizeDeps): TokenizedLine {
	const starts: number[] = [];
	const ends: number[] = [];
	const widths: number[] = [];
	const flags: number[] = [];
	const length = text.length;
	const { ansiCodeLength, segmenter, measureGraphemeWidth } = deps;

	let currentStart = -1;
	let currentEnd = -1;
	let currentWidth = 0;
	let currentTrusted = true;
	let currentHasVisible = false;
	let currentFlags = 0;
	let currentKind: TokenKind = WORD_TOKEN;
	let pendingAnsiStart = -1;
	let pendingBoundaryJoins = false;
	let lineWidth = 0;
	let widthTrusted = text.indexOf("\t") === -1;
	let hasVisibleChunk = false;
	let previousChunkJoins = false;
	let ansiSinceChunk = false;
	let i = 0;

	const finishCurrent = (): void => {
		if (currentStart < 0) return;
		starts.push(currentStart);
		ends.push(currentEnd);
		widths.push(currentTrusted ? currentWidth : -1);
		const isPureAsciiSpace = currentKind === SPACE_TOKEN && (currentFlags & TOKEN_HAS_ANSI) === 0;
		flags.push(isPureAsciiSpace ? TOKEN_IS_ASCII_SPACE : currentFlags);
		currentStart = -1;
		currentEnd = -1;
		currentWidth = 0;
		currentTrusted = true;
		currentHasVisible = false;
		currentFlags = 0;
	};

	const consumePendingAnsi = (segStart: number): void => {
		if (pendingAnsiStart >= 0) {
			if (currentHasVisible && pendingBoundaryJoins) currentTrusted = false;
			if (currentStart < 0) currentStart = pendingAnsiStart;
			currentFlags |= TOKEN_HAS_ANSI;
			pendingAnsiStart = -1;
		} else if (currentStart < 0) {
			currentStart = segStart;
		}
		pendingBoundaryJoins = false;
	};

	const addSpaceRun = (segStart: number, segEnd: number): void => {
		if (currentStart >= 0 && currentKind !== SPACE_TOKEN) finishCurrent();
		consumePendingAnsi(segStart);
		currentKind = SPACE_TOKEN;
		currentHasVisible = true;
		currentEnd = segEnd;
		const w = segEnd - segStart;
		currentWidth += w;
		lineWidth += w;
	};

	const addWordSegment = (segStart: number, segEnd: number, segmentWidth: number): void => {
		if (currentStart >= 0 && currentKind !== WORD_TOKEN) finishCurrent();
		consumePendingAnsi(segStart);
		currentKind = WORD_TOKEN;
		currentHasVisible = true;
		currentEnd = segEnd;
		currentWidth += segmentWidth;
		lineWidth += segmentWidth;
	};

	const pushStandalone = (segStart: number, segEnd: number, segmentWidth: number): void => {
		finishCurrent();
		const hasPending = pendingAnsiStart >= 0;
		starts.push(hasPending ? pendingAnsiStart : segStart);
		ends.push(segEnd);
		widths.push(segmentWidth);
		flags.push(hasPending ? TOKEN_HAS_ANSI : 0);
		pendingAnsiStart = -1;
		pendingBoundaryJoins = false;
		lineWidth += segmentWidth;
	};

	const processPlainRange = (rangeStart: number, rangeEnd: number): void => {
		let p = rangeStart;
		while (p < rangeEnd) {
			const unit = text.charCodeAt(p);
			if (unit === 0x20) {
				let q = p + 1;
				while (q < rangeEnd && text.charCodeAt(q) === 0x20) q++;
				addSpaceRun(p, q);
				p = q;
				continue;
			}
			if (unit >= 0x21 && unit <= 0x7e) {
				let q = p + 1;
				while (q < rangeEnd) {
					const c = text.charCodeAt(q);
					if (c < 0x21 || c > 0x7e) break;
					q++;
				}
				addWordSegment(p, q, q - p);
				currentFlags |= TOKEN_HAS_NON_WHITESPACE;
				p = q;
				continue;
			}
			let code = unit;
			let next = p + 1;
			if (unit >= 0xd800 && unit <= 0xdbff && next < rangeEnd) {
				const low = text.charCodeAt(next);
				if (low >= 0xdc00 && low <= 0xdfff) {
					code = (unit - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
					next++;
				}
			}
			const cached = lookupCodePointWidth(code);
			const segmentWidth =
				cached >= 0 ? cached : cacheCodePointWidth(code, text.slice(p, next), measureGraphemeWidth);
			if (code >= 0x80 && isCjkBreakCodePointAt(code, text, p)) {
				pushStandalone(p, next, segmentWidth);
			} else {
				addWordSegment(p, next, segmentWidth);
				if (code === 0x09) currentTrusted = false;
			}
			p = next;
		}
	};

	const addWindowSegment = (segStart: number, segment: string): void => {
		const segEnd = segStart + segment.length;
		if (segment === " ") {
			addSpaceRun(segStart, segEnd);
			return;
		}
		const segmentWidth = cachedGraphemeWidth(segment, measureGraphemeWidth);
		const breaksCjk =
			segment.length === 1
				? segment.charCodeAt(0) >= 0x80 && isCjkBreakCodePointAt(segment.charCodeAt(0), segment, 0)
				: cjkBreakRegex.test(segment);
		if (breaksCjk) {
			pushStandalone(segStart, segEnd, segmentWidth);
			return;
		}
		addWordSegment(segStart, segEnd, segmentWidth);
		if (segment.indexOf("\t") !== -1) currentTrusted = false;
	};

	while (i < length) {
		if (text.charCodeAt(i) === 0x1b) {
			const ansiLength = ansiCodeLength(text, i);
			if (ansiLength > 0) {
				if (hasVisibleChunk) ansiSinceChunk = true;
				if (pendingAnsiStart < 0) pendingAnsiStart = i;
				i += ansiLength;
				continue;
			}
		}

		let end = text.indexOf("\x1b", i + 1);
		while (end !== -1 && ansiCodeLength(text, end) === 0) {
			end = text.indexOf("\x1b", end + 1);
		}
		if (end === -1) end = length;

		if (isPrintableAsciiRange(text, i, end)) {
			pendingBoundaryJoins = ansiSinceChunk && previousChunkJoins;
			if (pendingBoundaryJoins) widthTrusted = false;
			processPlainRange(i, end);
			previousChunkJoins = false;
		} else {
			const chunk = text.slice(i, end);
			const chunkHasJoining = GRAPHEME_JOINING_REGEX.test(chunk);
			pendingBoundaryJoins =
				ansiSinceChunk && (previousChunkJoins || (chunkHasJoining && firstCodePointJoinsNeighbour(chunk)));
			if (pendingBoundaryJoins) widthTrusted = false;
			if (!chunkHasJoining) {
				processPlainRange(i, end);
			} else {
				const windows = graphemeWindows(chunk);
				let cursor = 0;
				for (let w = 0; w < windows.length; w += 2) {
					const windowStart = windows[w] ?? 0;
					const windowEnd = windows[w + 1] ?? chunk.length;
					if (cursor < windowStart) processPlainRange(i + cursor, i + windowStart);
					for (const { segment, index } of segmenter.segment(chunk.slice(windowStart, windowEnd))) {
						addWindowSegment(i + windowStart + index, segment);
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

	if (pendingAnsiStart >= 0) {
		if (currentStart >= 0) {
			currentEnd = length;
			currentFlags |= TOKEN_HAS_ANSI;
		} else if (starts.length > 0) {
			const last = starts.length - 1;
			ends[last] = length;
			flags[last] = (flags[last] ?? 0) | TOKEN_HAS_ANSI;
		} else {
			currentStart = pendingAnsiStart;
			currentEnd = length;
			currentFlags = TOKEN_HAS_ANSI;
		}
	}

	finishCurrent();
	return { starts, ends, widths, flags, width: lineWidth, widthTrusted };
}
