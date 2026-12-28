import { crc32, deflateSync } from "node:zlib";
import {
	boundedCacheTotals,
	type ProcessTerminal,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
	TUI,
} from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import { ToolExecutionImages } from "../../src/modes/interactive/components/tool-execution-images.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";

function pngChunk(type: string, body: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header.writeUInt32BE(body.length, 0);
	header.write(type, 4, "ascii");
	const checksum = Buffer.alloc(4);
	checksum.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), body])), 0);
	return Buffer.concat([header, body, checksum]);
}

/** An 8-bit grayscale PNG, each row a different shade, as base64. */
function png(width: number, height: number, shade = 0): string {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	const raw = Buffer.alloc((width + 1) * height);
	for (let row = 0; row < height; row++) {
		raw.fill((row + shade) % 256, row * (width + 1) + 1, (row + 1) * (width + 1));
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw)),
		pngChunk("IEND", Buffer.alloc(0)),
	]).toString("base64");
}

const imageResult = (...images: string[]) => ({
	content: images.map((data) => ({ type: "image" as const, data, mimeType: "image/png" })),
	isError: false,
});

/** The PNG a rendered card sends to a Kitty terminal: the payload of its chunks put together again. */
function transmittedPng(lines: readonly string[]): Buffer | undefined {
	const chunks = [...lines.join("").matchAll(/\x1b_G[^;]*;([^\x1b]*)\x1b\\/g)].map((match) => match[1] ?? "");
	return chunks.length === 0 ? undefined : Buffer.from(chunks.join(""), "base64");
}

const pixels = (image: Buffer | undefined) =>
	image === undefined ? undefined : { width: image.readUInt32BE(16), height: image.readUInt32BE(20) };

/** `changed` settles when the images report their next asynchronous change. */
function watchedImages(): { images: ToolExecutionImages; changed: () => Promise<void> } {
	let settle: (() => void) | undefined;
	const images = new ToolExecutionImages(() => settle?.());
	return {
		images,
		changed: () =>
			new Promise<void>((resolve) => {
				settle = resolve;
			}),
	};
}

describe("the images of a tool card", () => {
	beforeAll(() => {
		initTheme("dark");
	});
	beforeEach(() => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 20 });
	});
	afterEach(() => {
		setCellDimensions({ widthPx: 9, heightPx: 18 });
		resetCapabilitiesCache();
	});

	it("are sent at the size of their cells: a screenshot's rows are held, then filled by a preview no wider than its box", async () => {
		// Given: a card that receives a screenshot far larger than the 60 cells it is drawn in
		const { images, changed } = watchedImages();
		const original = png(2400, 1500);
		const ready = changed();
		images.updateResult(imageResult(original));

		// When: it renders before and after its preview is made
		const held = images.render(100);
		await ready;
		const shown = images.render(100);

		// Then: the rows it held, under a loading label, are the rows the picture takes, and the terminal gets 960 pixels
		// instead of 2400
		const labelled = (lines: readonly string[]) => lines.filter((line) => line.includes("[Image Loading...]")).length;
		expect(transmittedPng(held)).toBeUndefined();
		expect({ held: labelled(held), shown: labelled(shown) }).toEqual({ held: 1, shown: 0 });
		expect(shown).toHaveLength(held.length);
		expect(pixels(transmittedPng(shown))).toEqual({ width: 960, height: 600 });
		images.dispose();
	});

	it("show a picture that already fits its cells at once, byte for byte", () => {
		const { images } = watchedImages();
		const original = png(300, 200);
		images.updateResult(imageResult(original));

		expect(transmittedPng(images.render(100))?.toString("base64")).toBe(original);
		images.dispose();
	});

	it("hold no picture between two renders, and paint the same rows again", async () => {
		// Given: a card with a scaled screenshot and a small picture
		const { images, changed } = watchedImages();
		const ready = changed();
		images.updateResult(imageResult(png(2400, 1500, 7), png(300, 200, 7)));
		await ready;
		const cached = () => boundedCacheTotals().find((cache) => cache.name === "image.rendered-lines")?.entries ?? 0;
		const cachedBefore = cached();

		// When: it is painted twice
		const painted = images.render(100);
		const kept = { components: images.children.length, cachedLines: cached() - cachedBefore };
		const repainted = images.render(100);

		// Then: nothing of the first paint stayed with the card, and the second paint is the same
		expect(painted.filter((line) => line.includes("\x1b_G"))).toHaveLength(2);
		expect(kept).toEqual({ components: 0, cachedLines: 0 });
		expect(repainted).toStrictEqual(painted);
		images.dispose();
	});

	it("keep the preview of the image a result ends with when an earlier one is still being scaled", async () => {
		// Given: a partial result's screenshot is replaced by the final one before its preview is made
		const { images, changed } = watchedImages();
		const final = png(2000, 1000, 3);
		const ready = changed();
		images.updateResult(imageResult(png(2400, 1500, 1)));
		images.updateResult(imageResult(final));

		// When: the queue has made the one preview that is still wanted
		await ready;

		// Then
		expect(pixels(transmittedPng(images.render(100)))).toEqual({ width: 960, height: 480 });
		images.dispose();
	});

	it("leave the card's retained result without image data", () => {
		const terminal = { columns: 100, rows: 30 } as ProcessTerminal;
		const card = new ToolExecutionComponent("custom_tool", "preview-card", {}, {}, undefined, new TUI(terminal), "/");
		const original = png(300, 200, 9);
		card.updateResult({
			...imageResult(original),
			content: [{ type: "text", text: "done" }, ...imageResult(original).content],
		});

		expect(card.presentationSnapshot.state.result?.content).toEqual([
			{ type: "text", text: "done" },
			{ type: "image", data: "", mimeType: "image/png" },
		]);
		expect(transmittedPng(card.render(100))?.toString("base64")).toBe(original);
		card.dispose();
	});
});
