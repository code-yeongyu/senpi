// The CJK density correction counts the last code point of the Hangul Jamo block as CJK.
import { describe, expect, it } from "vitest";
import { cjkExtraChars } from "../../src/core/compaction/wire-tokens.ts";

describe("the CJK range boundaries", () => {
	it("counts the last Hangul Jamo code point U+11FF", () => {
		expect(cjkExtraChars("\u11ff")).toBe(2);
		expect(cjkExtraChars("\u1100")).toBe(2);
	});
});
