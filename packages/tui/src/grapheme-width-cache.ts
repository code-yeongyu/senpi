// Code points that can share a grapheme cluster with a neighbour (UAX #29 GB3-GB13). JavaScript exposes no
// Grapheme_Cluster_Break property, so each joining class is matched through one it does expose: CR (GB3); Grapheme_Extend,
// Emoji_Modifier and Cf for Extend, ZWJ and the Prepend format marks (GB9, GB9b, GB11); Mc for SpacingMark (GB9a);
// Regional_Indicator (GB12, GB13); and every Lo letter outside Han, kana and the precomposed Hangul syllables
// U+AC00..U+D7A3, which covers the conjoining jamo (GB6-GB8), the Prepend letters and the Lo spacing marks such as Thai
// and Lao AM. Private use joins on some ICU builds, and Cn and Cs send code points this engine does not know, and lone
// surrogates, to the segmenter.
export const GRAPHEME_JOINING_REGEX =
	/[\r\p{Grapheme_Extend}\p{Emoji_Modifier}\p{Cf}\p{Mc}\p{Regional_Indicator}\p{Co}\p{Cn}\p{Cs}[\p{Lo}--[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\uAC00-\uD7A3]]]/v;

export const cjkBreakRegex =
	/[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;

const GRAPHEME_JOIN_UNKNOWN = 0;
const GRAPHEME_JOIN_FALSE = 1;
const GRAPHEME_JOIN_TRUE = 2;
const joiningCodePoints = new Uint8Array(0x10000);
const joiningAstralCodePoints = new Map<number, boolean>();
const CODE_POINT_MAP_LIMIT = 1024;
// Plain code units bridged between two joining runs inside one Intl.Segmenter call so dense emoji/mark runs
// share one ICU break-iterator clone while long plain spans stay on the code-point fast path.
const GRAPHEME_WINDOW_GAP_LIMIT = 16;

const SINGLE_CODE_UNIT_WIDTH_UNKNOWN = 255;
const singleCodeUnitWidths = new Uint8Array(0x10000).fill(SINGLE_CODE_UNIT_WIDTH_UNKNOWN);
const astralCodePointWidths = new Map<number, number>();
const complexGraphemeWidths = new Map<string, number>();

const CJK_BREAK_UNKNOWN = 0;
const CJK_BREAK_FALSE = 1;
const CJK_BREAK_TRUE = 2;
const cjkBreakCodePoints = new Uint8Array(0x10000);
const cjkBreakAstralCodePoints = new Map<number, boolean>();

function codePointJoinsNeighbour(code: number, text: string, index: number): boolean {
	if (code <= 0xffff) {
		const cached = joiningCodePoints[code];
		if (cached !== GRAPHEME_JOIN_UNKNOWN) return cached === GRAPHEME_JOIN_TRUE;
		const joins = GRAPHEME_JOINING_REGEX.test(text.slice(index, index + 1));
		joiningCodePoints[code] = joins ? GRAPHEME_JOIN_TRUE : GRAPHEME_JOIN_FALSE;
		return joins;
	}
	const cached = joiningAstralCodePoints.get(code);
	if (cached !== undefined) return cached;
	const joins = GRAPHEME_JOINING_REGEX.test(text.slice(index, index + 2));
	if (joiningAstralCodePoints.size < CODE_POINT_MAP_LIMIT) joiningAstralCodePoints.set(code, joins);
	return joins;
}

export function firstCodePointJoinsNeighbour(text: string): boolean {
	const cp = text.codePointAt(0);
	if (cp === undefined) return false;
	return (cp >= 0x80 || cp === 0x0d) && codePointJoinsNeighbour(cp, text, 0);
}

export function lastCodePointJoinsNeighbour(text: string): boolean {
	let start = text.length - 1;
	if (start < 0) return false;
	const low = text.charCodeAt(start);
	if (low >= 0xdc00 && low <= 0xdfff && start > 0) {
		const high = text.charCodeAt(start - 1);
		if (high >= 0xd800 && high <= 0xdbff) start--;
	}
	const cp = text.codePointAt(start);
	if (cp === undefined) return false;
	return (cp >= 0x80 || cp === 0x0d) && codePointJoinsNeighbour(cp, text, start);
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

/**
 * Locate [start, end) windows in `text` that contain joining code points plus one neighbouring code point on each
 * side. No grapheme cluster spans two adjacent non-joining code points, so only these windows need Intl.Segmenter.
 */
export function graphemeWindows(text: string): number[] {
	const length = text.length;
	const windows: number[] = [];
	let windowStart = -1;
	let windowLastJoinEnd = -1;
	let scan = 0;
	while (scan < length) {
		const code = text.codePointAt(scan) ?? 0;
		const next = scan + (code > 0xffff ? 2 : 1);
		if ((code >= 0x80 || code === 0x0d) && codePointJoinsNeighbour(code, text, scan)) {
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

export function* segmentGraphemeWindows(text: string, segmenter: Intl.Segmenter): Generator<string> {
	const length = text.length;
	const windows = graphemeWindows(text);
	let index = 0;
	for (let w = 0; w < windows.length; w += 2) {
		const start = windows[w] ?? 0;
		const end = windows[w + 1] ?? length;
		while (index < start) {
			const next = codePointEnd(text, index);
			yield text.slice(index, next);
			index = next;
		}
		for (const { segment } of segmenter.segment(text.slice(start, end))) yield segment;
		index = end;
	}
	while (index < length) {
		const next = codePointEnd(text, index);
		yield text.slice(index, next);
		index = next;
	}
}

export function lookupCodePointWidth(code: number): number {
	if (code >= 0x20 && code <= 0x7e) return 1;
	if (code === 0x09) return 3;
	if (code <= 0xffff) {
		const cached = singleCodeUnitWidths[code];
		return cached !== undefined && cached !== SINGLE_CODE_UNIT_WIDTH_UNKNOWN ? cached : -1;
	}
	return astralCodePointWidths.get(code) ?? -1;
}

export function cacheCodePointWidth(code: number, segment: string, measure: (segment: string) => number): number {
	const width = measure(segment);
	if (code <= 0xffff) {
		singleCodeUnitWidths[code] = width;
	} else if (astralCodePointWidths.size < CODE_POINT_MAP_LIMIT) {
		astralCodePointWidths.set(code, width);
	}
	return width;
}

export function cachedGraphemeWidth(segment: string, measure: (segment: string) => number): number {
	if (segment.length === 1) {
		const code = segment.charCodeAt(0);
		const cached = lookupCodePointWidth(code);
		return cached >= 0 ? cached : cacheCodePointWidth(code, segment, measure);
	}
	if (segment.length === 2) {
		const high = segment.charCodeAt(0);
		const low = segment.charCodeAt(1);
		if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) {
			const code = (high - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
			const cached = lookupCodePointWidth(code);
			return cached >= 0 ? cached : cacheCodePointWidth(code, segment, measure);
		}
	}
	const cached = complexGraphemeWidths.get(segment);
	if (cached !== undefined) return cached;
	const width = measure(segment);
	if (complexGraphemeWidths.size < CODE_POINT_MAP_LIMIT) complexGraphemeWidths.set(segment, width);
	return width;
}

function plainRangeWidth(text: string, range: readonly [number, number], measure: (segment: string) => number): number {
	let width = 0;
	let i = range[0];
	const end = range[1];
	while (i < end) {
		const unit = text.charCodeAt(i);
		if (unit >= 0x20 && unit <= 0x7e) {
			width++;
			i++;
			continue;
		}
		let code = unit;
		let next = i + 1;
		if (unit >= 0xd800 && unit <= 0xdbff && next < end) {
			const low = text.charCodeAt(next);
			if (low >= 0xdc00 && low <= 0xdfff) {
				code = (unit - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
				next++;
			}
		}
		const cached = lookupCodePointWidth(code);
		width += cached >= 0 ? cached : cacheCodePointWidth(code, text.slice(i, next), measure);
		i = next;
	}
	return width;
}

export function windowedTextWidth(
	clean: string,
	segmenter: Intl.Segmenter,
	measure: (segment: string) => number,
): number {
	if (!GRAPHEME_JOINING_REGEX.test(clean)) return plainRangeWidth(clean, [0, clean.length], measure);
	const windows = graphemeWindows(clean);
	let width = 0;
	let index = 0;
	for (let w = 0; w < windows.length; w += 2) {
		const start = windows[w] ?? 0;
		const end = windows[w + 1] ?? clean.length;
		if (index < start) width += plainRangeWidth(clean, [index, start], measure);
		for (const { segment } of segmenter.segment(clean.slice(start, end))) {
			width += cachedGraphemeWidth(segment, measure);
		}
		index = end;
	}
	if (index < clean.length) width += plainRangeWidth(clean, [index, clean.length], measure);
	return width;
}

export function isCjkBreakCodePointAt(code: number, text: string, index: number): boolean {
	if (code <= 0xffff) {
		const cached = cjkBreakCodePoints[code];
		if (cached !== CJK_BREAK_UNKNOWN) return cached === CJK_BREAK_TRUE;
		const breaks = cjkBreakRegex.test(text.slice(index, index + 1));
		cjkBreakCodePoints[code] = breaks ? CJK_BREAK_TRUE : CJK_BREAK_FALSE;
		return breaks;
	}
	const cached = cjkBreakAstralCodePoints.get(code);
	if (cached !== undefined) return cached;
	const breaks = cjkBreakRegex.test(text.slice(index, index + 2));
	if (cjkBreakAstralCodePoints.size < CODE_POINT_MAP_LIMIT) cjkBreakAstralCodePoints.set(code, breaks);
	return breaks;
}
