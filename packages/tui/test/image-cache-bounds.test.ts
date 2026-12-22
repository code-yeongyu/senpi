import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { boundedCacheTotals } from "../src/bounded-cache.ts";
import { Image } from "../src/components/image.ts";
import { getCapabilities, setCapabilities } from "../src/terminal-image.ts";

// senpi#9310: Image rendered escape-sequence lines must share a byte-bounded cache and release on dispose().

function makeBase64(idx: number, size = 300_000): string {
	const tag = `IMG_${idx}_`;
	return (tag + "A".repeat(120)).repeat(Math.ceil(size / (tag.length + 120))).slice(0, size);
}

describe("Image bounded render cache and dispose (senpi#9310)", () => {
	it("bounds rendered Kitty escape sequences in a shared BoundedCache and evicts on dispose()", () => {
		const previousCaps = getCapabilities();
		setCapabilities({ ...previousCaps, images: "kitty", trueColor: true, hyperlinks: false });
		try {
			const images: Image[] = [];
			for (let i = 0; i < 30; i++) {
				const img = new Image(
					makeBase64(i, 300_000),
					"image/png",
					{ fallbackColor: (s) => s },
					{ maxWidthCells: 40 },
					{ widthPx: 800, heightPx: 600 },
				);
				const lines = img.render(100);
				assert.ok(lines.length > 0);
				images.push(img);
			}

			const row = boundedCacheTotals().find((entry) => entry.name === "image.rendered-lines");
			assert.ok(row, "expected image.rendered-lines cache to register in boundedCacheTotals()");
			assert.ok(row.bytes <= row.maxBytes, `expected bytes (${row.bytes}) <= maxBytes (${row.maxBytes})`);
			assert.ok(row.entries < images.length, "expected older rendered image lines to be evicted under budget");

			for (const img of images) img.dispose();
			const afterDispose = boundedCacheTotals().find((entry) => entry.name === "image.rendered-lines");
			assert.equal(afterDispose?.entries, 0);
			assert.equal(afterDispose?.bytes, 0);
		} finally {
			setCapabilities(previousCaps);
		}
	});
});
