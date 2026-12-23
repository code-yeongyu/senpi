import assert from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	getGraphemeSegmenter,
	graphemeSegments,
	splitLinesWithAnsi,
	stripTerminalSequences,
	visibleWidth,
	wrapTextWithAnsi,
} from "../src/utils.ts";

// Golden reference outputs captured before senpi#9360 for each fast-path / fallback class.
interface WrapCase {
	readonly w: number;
	readonly lines: readonly string[];
	readonly ranges: readonly (readonly [number, number])[];
}
interface ParityCase {
	readonly name: string;
	readonly input: string;
	readonly width: number;
	readonly wraps: readonly WrapCase[];
}

const cases: readonly ParityCase[] = JSON.parse(
	readFileSync(new URL("./fixtures/wrap-width-parity.json", import.meta.url), "utf8"),
);

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const FUZZ_ATOMS = [
	"a",
	"z",
	" ",
	"  ",
	"\t",
	"\n",
	"\r\n",
	"\r",
	"hello",
	"supercalifragilistic",
	"中",
	"文",
	"あ",
	"한",
	"\u1100",
	"\u1161",
	"\uAC00",
	"\u0301",
	"\u200D",
	"\uFE0F",
	"\u{1F468}",
	"\u{1F469}",
	"\u{1F1F0}",
	"\u{1F1F7}",
	"\u{1F44D}\u{1F3FD}",
	"\u0915\u094D\u0937",
	"\u0E17\u0E33",
	"\u3000",
	"\x1b[0m",
	"\x1b[1m",
	"\x1b[4m",
	"\x1b[24m",
	"\x1b[31m",
	"\x1b[48;2;10;20;30m",
	"\x1b]8;;https://example.com/a\x07",
	"\x1b]8;;\x07",
	"\x1b]8;id=1;https://example.com/b\x1b\\",
	"\x1b]8;;\x1b\\",
	"\x1b]133;A\x07",
	"\x1b[31",
] as const;

const ASCII_ATOMS = ["a", "bb", "hello", "world", "longunbrokenword", " ", "  ", "   "] as const;

describe("visibleWidth and wrapTextWithAnsi parity (#9360)", () => {
	for (const testCase of cases) {
		it(`keeps ${testCase.name} widths, lines and source ranges`, () => {
			assert.strictEqual(visibleWidth(testCase.input), testCase.width);
			for (const expected of testCase.wraps) {
				const ranges: [number, number][] = [];
				const lines = wrapTextWithAnsi(testCase.input, expected.w, (start, end) => ranges.push([start, end]));
				assert.deepStrictEqual({ w: expected.w, lines, ranges }, expected);
			}
		});
	}

	it("preserves graphemeSegments, splitLinesWithAnsi, OSC-8 balance, and width invariants across seeded mixed fuzz", () => {
		const rand = mulberry32(0x93600001);
		const segmenter = getGraphemeSegmenter();
		const widths = [4, 11, 24, 60] as const;

		for (let i = 0; i < 120; i++) {
			const count = 2 + Math.floor(rand() * 20);
			let input = "";
			for (let k = 0; k < count; k++) {
				const atom = FUZZ_ATOMS[Math.floor(rand() * FUZZ_ATOMS.length)] ?? "";
				input += atom;
			}

			const stripped = stripTerminalSequences(input);
			const expectedClusters = Array.from(segmenter.segment(stripped), ({ segment }) => segment);
			assert.deepStrictEqual([...graphemeSegments(stripped)], expectedClusters, `grapheme mismatch #${i}`);

			const width = widths[i % widths.length] ?? 24;
			const wrappedWhole = wrapTextWithAnsi(input, width);
			const wrappedSplit = splitLinesWithAnsi(input).flatMap((line) => wrapTextWithAnsi(line, width));
			assert.deepStrictEqual(wrappedWhole, wrappedSplit, `splitLinesWithAnsi parity #${i} w=${width}`);

			const ranges: [number, number][] = [];
			const wrappedWithRanges = wrapTextWithAnsi(input, width, (start, end) => ranges.push([start, end]));
			assert.deepStrictEqual(wrappedWithRanges, wrappedWhole, `onLine parity #${i} w=${width}`);
			assert.strictEqual(ranges.length, wrappedWhole.length);
			const lineTotal =
				input.split(/\r\n|\r|\n/).reduce((sum, part) => sum + stripTerminalSequences(part).length, 0) +
				(input.match(/\r\n|\r|\n/g)?.reduce((sum, sep) => sum + sep.length, 0) ?? 0);
			for (const [start, end] of ranges) {
				assert.ok(start >= 0 && end >= start && end <= lineTotal, `range bounds #${i}`);
			}
		}
	});

	it("matches the general ANSI wrapping path on randomized printable-ASCII lines and edge cases", () => {
		const rand = mulberry32(0x93600002);
		assert.deepStrictEqual(wrapTextWithAnsi("   hello world", 5), ["", "hello", "world"]);
		assert.deepStrictEqual(wrapTextWithAnsi("      ", 5), [""]);
		assert.deepStrictEqual(wrapTextWithAnsi("   abcdefghij", 5), ["", "abcde", "fghij"]);
		const leadingRanges: [number, number][] = [];
		assert.deepStrictEqual(
			wrapTextWithAnsi("   hello world", 5, (start, end) => leadingRanges.push([start, end])),
			["", "hello", "world"],
		);
		assert.deepStrictEqual(leadingRanges, [
			[0, 0],
			[3, 8],
			[9, 14],
		]);

		const linesToCheck = ["abc   def   ghi   ", "short", "a".repeat(25)];
		for (let i = 0; i < 80; i++) {
			const count = 1 + Math.floor(rand() * 16);
			let line = "x";
			for (let k = 0; k < count; k++) line += ASCII_ATOMS[Math.floor(rand() * ASCII_ATOMS.length)] ?? "";
			linesToCheck.push(line);
		}

		for (const line of linesToCheck) {
			for (const width of [1, 5, 10, 40]) {
				const fastRanges: [number, number][] = [];
				const fastLines = wrapTextWithAnsi(line, width, (start, end) => fastRanges.push([start, end]));

				// Prepending a no-op SGR reset to a non-space-leading ASCII line routes through the general ANSI tokenizer.
				const generalRanges: [number, number][] = [];
				const generalLines = wrapTextWithAnsi(`\x1b[0m${line}`, width, (start, end) =>
					generalRanges.push([start, end]),
				).map((row) => stripTerminalSequences(row));

				assert.deepStrictEqual(fastLines, generalLines, `ASCII parity for ${JSON.stringify(line)} w=${width}`);
				assert.deepStrictEqual(fastRanges, generalRanges, `ASCII ranges for ${JSON.stringify(line)} w=${width}`);
				for (let idx = 0; idx < fastLines.length; idx++) {
					const row = fastLines[idx] ?? "";
					const range = fastRanges[idx] ?? [0, 0];
					assert.ok(row.length <= width, `ASCII row exceeds width ${width}: ${JSON.stringify(row)}`);
					assert.strictEqual(line.slice(range[0], range[1]), row);
				}
			}
		}
	});

	it("falls back safely on ANSI inserted inside joining clusters, tabs, and non-positive widths", () => {
		const splitCombining = `e\x1b[31m\u0301\x1b[0m tail`;
		assert.strictEqual(visibleWidth(splitCombining), 6);
		assert.deepStrictEqual(wrapTextWithAnsi(splitCombining, 6), [splitCombining]);

		const splitZwj = `\u{1F468}\x1b[31m\u200D\u{1F469}\x1b[0m ok`;
		assert.strictEqual(visibleWidth(splitZwj), 5);
		assert.deepStrictEqual(wrapTextWithAnsi(splitZwj, 5), [splitZwj]);

		// Short line with tab must not take the line.length * 2 <= width shortcut (tab is 3 columns).
		const shortTab = "\t\t";
		assert.strictEqual(visibleWidth(shortTab), 6);
		assert.deepStrictEqual(wrapTextWithAnsi(shortTab, 4), [""]);
	});
});
