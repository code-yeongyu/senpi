import { expect, it } from "vitest";
import { truncateTail } from "../../../src/core/tools/truncate.ts";

// senpi#8995: a small byte budget still allowed many short lines, each prepended to a growing array.
it("keeps a large custom line budget in order and counts the final LF only in the input", () => {
	const first = "a\n".repeat(5000);
	const keep = "b\n".repeat(10_000) + "c\n".repeat(10_000);
	expect(truncateTail(first + keep, { maxBytes: 50_000, maxLines: 20_000 })).toEqual({
		content: keep.slice(0, -1),
		truncated: true,
		truncatedBy: "lines",
		totalLines: 25_000,
		totalBytes: 50_000,
		outputLines: 20_000,
		outputBytes: 39_999,
		lastLinePartial: false,
		firstLineExceedsLimit: false,
		maxBytes: 50_000,
		maxLines: 20_000,
	});
});

it("distinguishes an empty result from a retained empty row", () => {
	expect(truncateTail("", { maxBytes: -1 })).toMatchObject({
		content: "",
		totalLines: 0,
		outputLines: 0,
		truncatedBy: "lines",
		lastLinePartial: false,
	});
	const blank = "\n".repeat(1_000_000);
	expect(truncateTail(blank, { maxBytes: 0 })).toMatchObject({
		content: "",
		totalLines: 1_000_000,
		outputLines: 1,
		outputBytes: 0,
		truncatedBy: "bytes",
		lastLinePartial: false,
	});
	expect(truncateTail(blank, { maxLines: 0 })).toMatchObject({
		content: "",
		outputLines: 0,
		outputBytes: 0,
		truncatedBy: "lines",
	});
	expect(truncateTail("\n\n\n", { maxBytes: 1, maxLines: 2 })).toMatchObject({
		content: "\n",
		outputLines: 2,
		outputBytes: 1,
		truncatedBy: "lines",
	});
});

it("counts complete Unicode rows and clips only a single oversized last row at a UTF-8 boundary", () => {
	const text = "skip\n" + "🙂".repeat(50_000) + "\uFEFF한🙂\n";
	for (const [maxBytes, content, outputBytes] of [
		[10, "\uFEFF한🙂", 10],
		[9, "한🙂", 7],
		[6, "🙂", 4],
		[3, "", 0],
	] as const) {
		expect(truncateTail(text, { maxBytes })).toMatchObject({
			content,
			outputBytes,
			truncatedBy: "bytes",
			outputLines: 1,
			totalLines: 2,
			totalBytes: 200_016,
			lastLinePartial: true,
		});
	}
	expect(truncateTail("prefix\n한\n🙂\n", { maxBytes: 8 })).toMatchObject({
		content: "한\n🙂",
		outputLines: 2,
		outputBytes: 8,
		lastLinePartial: false,
	});
});

it("preserves lone surrogates on complete lines and replacement decoding on clipped lines", () => {
	const row = "x\ud800y";
	expect(truncateTail("before\n" + row, { maxBytes: 5 })).toMatchObject({
		content: row,
		outputBytes: 5,
		lastLinePartial: false,
	});
	expect(truncateTail(row, { maxBytes: 4 })).toMatchObject({
		content: "�y",
		outputBytes: 4,
		lastLinePartial: true,
	});
});

it("preserves unchanged and fractional limits, including a partial row that reaches the line cap", () => {
	expect(truncateTail("abc\n", { maxBytes: 4 })).toMatchObject({
		content: "abc\n",
		totalLines: 1,
		outputLines: 1,
		outputBytes: 4,
		truncated: false,
		truncatedBy: null,
	});
	expect(truncateTail("abcdef", { maxLines: 1, maxBytes: 3 })).toMatchObject({
		content: "def",
		outputBytes: 3,
		truncatedBy: "lines",
		lastLinePartial: true,
	});
	expect(truncateTail("a\nb\nc", { maxLines: 1.5 })).toMatchObject({
		content: "b\nc",
		outputLines: 2,
		truncatedBy: "lines",
	});
});
