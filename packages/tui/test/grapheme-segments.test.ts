import assert from "node:assert";
import { describe, it } from "node:test";
import { getGraphemeSegmenter, graphemeSegments } from "../src/index.ts";
import {
	extractSegments,
	getGraphemeCellRange,
	getOsc8LinkAtColumn,
	sliceWithWidth,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../src/utils.ts";

const segmenterClusters = (text: string): string[] =>
	Array.from(getGraphemeSegmenter().segment(text), ({ segment }) => segment);

describe("graphemeSegments", () => {
	it("yields the clusters Intl.Segmenter yields for single-code-point text and each joining class", () => {
		const inputs = [
			"",
			"plain ascii status line (12s, esc to interrupt)",
			"tab\tand\u0001control\u007f then LF\n",
			"한글 漢字 日本語 \u30A2\u30AB \uFF21\uFF0C\u3002\u300C\u300D \u0436\u03BB\u00E9 \u00A9\u2122\u2192\u280B\u2500",
			"\u{1F600}\u{20000}\u{1D49C} \u{1FAC8}",
			"a\r\nb",
			"e\u0301 \u304B\u3099 \uFF76\uFF9E",
			"\u{1F468}\u200D\u{1F469}\u200D\u{1F467}",
			"\u2764\uFE0F \u{1F44D}\u{1F3FD}",
			"\u{1F1F0}\u{1F1F7}\u{1F1FA}",
			"\u{1F3F4}\u{E0067}\u{E0062}\u{E007F}",
			"\u1100\u1161\u11A8 \uAC00\u11A8",
			"\u0915\u094D\u0915 \u0915\u0903",
			"\u0E17\u0E33 \u0EB3",
			"\u0600\u0661 \u0D4E\u0D15",
			"\u{16D63}a",
			"a\u00ADb\u200Bc",
			"\uF870a \uE000a",
			"\u0378a",
			"\uD800a\uDC00",
			"ㅋㅋ \u05D0\u05D1 \u0628",
		];
		for (const text of inputs) {
			assert.deepStrictEqual([...graphemeSegments(text)], segmenterClusters(text), JSON.stringify(text));
		}
	});

	it("splits every code point from neighbours of each joining class where Intl.Segmenter does", () => {
		// x follows an LV syllable (Extend, ZWJ, SpacingMark, V and T join there), precedes one (L and Prepend), follows
		// itself (regional indicators) and precedes LF (CR). The fast path yields one cluster per code point, so equal
		// counts mean equal clusters.
		for (let codePoint = 0; codePoint <= 0x10ffff; codePoint++) {
			if (codePoint === 0xd800) codePoint = 0xe000;
			const x = String.fromCodePoint(codePoint);
			const text = `\uAC00${x}\uAC00${x}${x}\n`;
			const actual = [...graphemeSegments(text)].length;
			const expected = segmenterClusters(text).length;
			if (actual !== expected) {
				assert.fail(`U+${codePoint.toString(16).toUpperCase()}: ${actual} clusters, Intl.Segmenter ${expected}`);
			}
		}
	});

	it("yields every cluster of a prefix but the last as it yields the whole text", () => {
		// The coding-agent streaming reveal segments a window of the unrevealed text and keeps the clusters ending inside it.
		const text =
			"ab 中文 \u{1F468}\u200D\u{1F469}\u200D\u{1F467}x e\u0301\u0323 \u1100\u1161\u11A8\uAC00\u11A8 \u{1F1F0}\u{1F1F7}\u{1F1EF} \u0915\u094D\u0937\u093F \u{1F44D}\u{1F3FD} 1\uFE0F\u20E3 a\r\nb \u{1F600} ok";
		const boundaries = [0];
		for (const character of text) boundaries.push((boundaries.at(-1) ?? 0) + character.length);
		for (const start of boundaries) {
			const whole = [...graphemeSegments(text.slice(start))];
			for (const end of boundaries.filter((boundary) => boundary > start)) {
				const kept = [...graphemeSegments(text.slice(start, end))].slice(0, -1);
				assert.deepStrictEqual(kept, whole.slice(0, kept.length), JSON.stringify(text.slice(start, end)));
			}
		}
	});
});

describe("width, truncation, slicing and wrapping on the grapheme fast paths", () => {
	const render = (text: string) => ({
		width: visibleWidth(text),
		truncated: truncateToWidth(text, 10, "…"),
		padded: truncateToWidth(text, 17, "...", true),
		slice: sliceWithWidth(text, 3, 9),
		strictSlice: sliceWithWidth(text, 5, 6, true),
		segments: extractSegments(text, 4, 9, 6, true),
		wrapped: wrapTextWithAnsi(text, 8),
		cell: getGraphemeCellRange(text, 6),
		link: getOsc8LinkAtColumn(text, visibleWidth(text) - 2),
	});
	// Recorded from 25a306ed1f, which segmented every run with Intl.Segmenter.
	const cases = [
		[
			"printable ASCII",
			"stream r1 line 7 lorem ipsum",
			{
				width: 28,
				truncated: "stream r1\x1b[0m…\x1b[0m",
				padded: "stream r1 line\x1b[0m...\x1b[0m",
				slice: { text: "eam r1 li", width: 9 },
				strictSlice: { text: "m r1 l", width: 6 },
				segments: { before: "stre", beforeWidth: 4, after: " line ", afterWidth: 6 },
				wrapped: ["stream", "r1 line", "7 lorem", "ipsum"],
				cell: { start: 6, end: 7 },
				link: undefined,
			},
		],
		[
			"ASCII with escape sequences and a tab",
			"\x1b[2m-\x1b[0m \x1b[36mWorking\x1b[0m\t\x1b[2m(12s, esc to interrupt)\x1b[0m \x1b]8;;https://example.com\x07link\x1b]8;;\x07",
			{
				width: 40,
				truncated: "\x1b[2m-\x1b[0m \x1b[36mWorking\x1b[0m…\x1b[0m",
				padded: "\x1b[2m-\x1b[0m \x1b[36mWorking\x1b[0m\t\x1b[2m(1\x1b[0m...\x1b[0m",
				slice: { text: "\x1b[2m\x1b[0m\x1b[36morking\x1b[0m\t", width: 9 },
				strictSlice: { text: "\x1b[2m\x1b[0m\x1b[36mking\x1b[0m", width: 4 },
				segments: { before: "\x1b[2m-\x1b[0m \x1b[36mWo", beforeWidth: 4, after: "\t\x1b[2m(12", afterWidth: 6 },
				wrapped: [
					"\x1b[2m-\x1b[0m",
					"\x1b[36mWorking\x1b[0m",
					"\t\x1b[2m(12s,",
					"\x1b[2mesc to",
					"\x1b[2minterrup",
					"\x1b[2mt)\x1b[0m \x1b]8;;https://example.com\x07link\x1b]8;;\x07",
				],
				cell: { start: 6, end: 7 },
				link: "https://example.com",
			},
		],
		[
			"non-ASCII with joining sequences",
			"\x1b[1m한글\x1b[22m 漢字 日本語 \u{1F600}\u{20000} ㅋㅋ e\u0301 \u{1F468}\u200D\u{1F469}\u200D\u{1F467} \u{1F1F0}\u{1F1F7} \u1100\u1161",
			{
				width: 37,
				truncated: "\x1b[1m한글\x1b[22m 漢字\x1b[0m…\x1b[0m",
				padded: "\x1b[1m한글\x1b[22m 漢字 日本\x1b[0m...\x1b[0m",
				slice: { text: "\x1b[1m\x1b[22m 漢字 日", width: 8 },
				strictSlice: { text: "\x1b[1m\x1b[22m漢字 ", width: 5 },
				segments: { before: "\x1b[1m한글", beforeWidth: 4, after: " 日本", afterWidth: 5 },
				wrapped: [
					"\x1b[1m한글\x1b[22m 漢",
					"字 日本",
					"語 \u{1F600}\u{20000}",
					"ㅋㅋ e\u0301",
					"\u{1F468}\u200D\u{1F469}\u200D\u{1F467} \u{1F1F0}\u{1F1F7} \u1100\u1161",
				],
				cell: { start: 5, end: 7 },
				link: undefined,
			},
		],
	] as const;
	for (const [name, text, expected] of cases) {
		it(`renders ${name} as the segmenter-only implementation did`, () => {
			assert.deepStrictEqual(render(text), expected);
		});
	}
});
