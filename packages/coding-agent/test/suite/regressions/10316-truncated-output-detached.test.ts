/**
 * senpi#10316: the kept end of a long output goes into the session's messages. As a slice it kept the whole output alive
 * there until the session was closed: on Node `structuredClone` hands a string back as it is.
 */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { detachedCopy } from "../../../src/core/tools/encoding.ts";
import { truncateTail } from "../../../src/core/tools/truncate.ts";
import { TextTap } from "../../../src/core/extensions/builtin/job-widgets/text-tap.ts";

setFlagsFromString("--expose-gc");
const collectGarbage: () => void = runInNewContext("gc");

function liveHeap(): number {
	collectGarbage();
	collectGarbage();
	return process.memoryUsage().heapUsed;
}

it("keeps only the end of a long output alive", () => {
	const line = `${"x".repeat(79)}\n`;
	const before = liveHeap();

	const kept = Array.from({ length: 16 }, () => truncateTail(Buffer.from(line.repeat(10_000)).toString("latin1")));

	// 16 outputs of 800 KB each, below the size from which Node keeps a string outside its heap; 16 times 50 KB stay.
	expect(liveHeap() - before).toBeLessThan(4_000_000);
	expect(kept.every(({ truncated, outputBytes }) => truncated && outputBytes <= 50 * 1024)).toBe(true);
});

it("keeps only its capacity of a widget's long output alive", () => {
	const before = liveHeap();

	const taps = Array.from({ length: 16 }, () => {
		const tap = new TextTap("output", "Output", 50_000);
		tap.append(Buffer.from("x".repeat(800_000)).toString("latin1"));
		return tap;
	});

	expect(liveHeap() - before).toBeLessThan(4_000_000);
	expect(taps.every((tap) => tap.read(0).text.length === 50_000)).toBe(true);
});

it("copies every text unchanged, lone surrogates included", () => {
	for (const text of ["", "plain", 'quotes " and \\ and \n', "한글 \u{1f600}", "a\ud800b", "\udc00", "\u0000\u2028"])
		expect(detachedCopy(text)).toBe(text);
});
