import assert from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { visibleWidth, wrapTextWithAnsi } from "../src/utils.ts";

// Outputs recorded from the reference implementation before the senpi#9360 fast paths (per-code-point width memo,
// grapheme windows, single-pass token widths). Each case targets one path those changes take.
interface WrapCase {
	readonly w: number;
	readonly lines: string[];
	readonly ranges: [number, number][];
}
interface ParityCase {
	readonly name: string;
	readonly input: string;
	readonly width: number;
	readonly wraps: WrapCase[];
}

const cases: ParityCase[] = JSON.parse(
	readFileSync(new URL("./fixtures/wrap-width-parity.json", import.meta.url), "utf8"),
);

describe("visibleWidth and wrapTextWithAnsi parity", () => {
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
});
