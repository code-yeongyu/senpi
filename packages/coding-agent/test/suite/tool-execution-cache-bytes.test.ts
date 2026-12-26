import { boundedCacheTotals, resetCapabilitiesCache, setCapabilities } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { tuiRenderCacheTotals } from "../../src/core/memory-report/memory-report-registry.ts";
import { ToolExecutionRenderCache } from "../../src/modes/interactive/components/tool-execution-cache.ts";
import { ToolExecutionImages } from "../../src/modes/interactive/components/tool-execution-images.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";

// senpi#1960 todo 2: the render cache is measurable - exact byte accounting per card and in the
// process-wide totals the memory report reads, so todo 17 can say what the cache costs.
// The report's `cachedLinesBytes` must equal the sum over cards of their rendered line bytes
// within 2% (the cross-check re-renders each card and sums); the same estimator runs both sides.

const BYTES_PER_LINE_SLOT = 8; // array pointer slot, matching the cache's own estimator

function renderedLineBytes(lines: readonly string[]): number {
	let bytes = lines.length * BYTES_PER_LINE_SLOT;
	for (const line of lines) bytes += line.length * 2;
	return bytes;
}

describe("tool-execution render cache byte accounting (#1960)", () => {
	it("keeps an exact byte count of cachedLines per card and in the module totals", () => {
		const cache = new ToolExecutionRenderCache();
		const totalsBefore = tuiRenderCacheTotals();
		const lines = ["line one", "a second, longer line", "3"];
		cache.store(80, "sig-1", lines);
		const totals = tuiRenderCacheTotals();
		expect(totals?.cachedLinesBytes).toBe((totalsBefore?.cachedLinesBytes ?? 0) + renderedLineBytes(lines));
		// When the store is replaced, the old lines leave the count
		const shorter = ["x"];
		cache.store(80, "sig-2", shorter);
		const replaced = tuiRenderCacheTotals();
		expect(replaced?.cachedLinesBytes).toBe((totalsBefore?.cachedLinesBytes ?? 0) + renderedLineBytes(shorter));
		cache.dispose();
		// Disposal returns every byte the card held
		const after = tuiRenderCacheTotals();
		expect(after?.cachedLinesBytes).toBe(totalsBefore?.cachedLinesBytes ?? 0);
	});

	it("does not cache lines larger than the shared budget allows one card, so the card renders them again", () => {
		const cache = new ToolExecutionRenderCache();
		const totalsBefore = tuiRenderCacheTotals();
		cache.store(80, "sig-huge", ["x".repeat(5 * 1024 * 1024)]);
		expect(cache.read(80, "sig-huge")).toBeUndefined();
		expect(tuiRenderCacheTotals()?.cachedLinesBytes).toBe(totalsBefore?.cachedLinesBytes);
		expect(tuiRenderCacheTotals()?.cachedLines).toBe(totalsBefore?.cachedLines);
		cache.dispose();
	});

	it("carries finished-card counts and result bytes on the totals the report reads", () => {
		const cache = new ToolExecutionRenderCache();
		const finishedBefore = tuiRenderCacheTotals()?.finishedCards ?? 0;
		const resultBefore = tuiRenderCacheTotals()?.resultBytes ?? 0;
		cache.finalizeResult(12345);
		const totals = tuiRenderCacheTotals();
		expect(totals?.finishedCards).toBe(finishedBefore + 1);
		expect(totals?.resultBytes).toBe(resultBefore + 12345);
		cache.dispose();
		const after = tuiRenderCacheTotals();
		expect(after?.finishedCards).toBe(finishedBefore);
		expect(after?.resultBytes).toBe(resultBefore);
	});
});

// Small 2x2 blue JPEG image (base64) - generated with ImageMagick. The real converter turns it into a PNG, and
// Kitty shows only PNGs, so a Kitty image sequence for it proves a conversion is available.
const TINY_JPEG =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AD3VTB3/2Q==";
const KITTY_IMAGE = "\x1b_G";

function jpegResult(count: number) {
	return {
		content: Array.from({ length: count }, () => ({
			type: "image" as const,
			data: TINY_JPEG,
			mimeType: "image/jpeg",
		})),
		isError: false,
	};
}

function imageOptions(showImages: boolean) {
	return { showImages, maxWidthCells: 60, showRendererFallback: false };
}

/** `done` settles on the `count`-th finished conversion an images component reports through `onConverted`. */
function conversions(count: number): { onConverted: () => void; done: Promise<void> } {
	let seen = 0;
	let settle: () => void = () => {};
	const done = new Promise<void>((resolve) => {
		settle = resolve;
	});
	return {
		onConverted: () => {
			seen += 1;
			if (seen === count) settle();
		},
		done,
	};
}

// senpi#1960: converted images share one byte-bounded cache across cards; a conversion it evicted is converted again.
describe("tool-execution converted image cache (#1960)", () => {
	beforeAll(() => {
		initTheme("dark");
	});
	afterEach(() => {
		resetCapabilitiesCache();
	});

	it("converts an image again after other conversions evicted it while its images were hidden", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		let firstConverted = conversions(1);
		const first = new ToolExecutionImages(() => firstConverted.onConverted());
		first.updateResult(jpegResult(1));
		await firstConverted.done;
		const shownAfterConversion = first.render(80).join("\n");

		// The hidden card's conversion stays only in the shared cache, which 64 conversions of another card fill.
		first.updateOptions(imageOptions(false));
		const filled = conversions(64);
		const other = new ToolExecutionImages(filled.onConverted);
		other.updateResult(jpegResult(64));
		await filled.done;
		const cacheRow = boundedCacheTotals().find((row) => row.name === "tool-execution.converted-images");

		firstConverted = conversions(1);
		first.updateOptions(imageOptions(true));
		const shownBeforeReconversion = first.render(80).join("\n");
		await firstConverted.done;

		expect(shownAfterConversion).toContain(KITTY_IMAGE);
		expect(cacheRow?.entries).toBe(64);
		expect(shownBeforeReconversion).not.toContain(KITTY_IMAGE);
		expect(first.render(80).join("\n")).toContain(KITTY_IMAGE);
		first.dispose();
		other.dispose();
	});
});
