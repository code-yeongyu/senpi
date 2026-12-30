import { crc32, deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ImagePreview, type ImagePreviewBox, ImagePreviewRenderer } from "../src/utils/image-resize.ts";

type Ask = (inputBytes: Uint8Array, box: ImagePreviewBox) => Promise<ImagePreview | null>;

function chunk(type: string, body: Buffer): Buffer {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(body.length, 0);
	head.write(type, 4, "latin1");
	const sum = Buffer.alloc(4);
	sum.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
	return Buffer.concat([head, body, sum]);
}

/** A grey 16x16 PNG. */
function png(): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(16, 0);
	header.writeUInt32BE(16, 4);
	header[8] = 8;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk(
			"IDAT",
			deflateSync(Buffer.concat(Array.from({ length: 16 }, () => Buffer.from([0, ...Array(16).fill(128)])))),
		),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

const BOX: ImagePreviewBox = { maxWidth: 8, maxHeight: 8 };
const asked = () => vi.spyOn(ImagePreviewRenderer.prototype as unknown as { ask: Ask }, "ask");

describe("the image worker of a run of previews", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("gives no preview for the image a working worker fails on, and asks a worker again for the next", async () => {
		// Given: a worker that answers, crashes on one image, and answers again
		const preview: ImagePreview = { png: new Uint8Array([1]), width: 1, height: 1 };
		const ask = asked()
			.mockResolvedValueOnce(preview)
			.mockRejectedValueOnce(new Error("Image worker exited with code 1"))
			.mockResolvedValueOnce(preview);
		const renderer = new ImagePreviewRenderer();

		// When
		const results = [
			await renderer.render(png(), BOX),
			await renderer.render(png(), BOX),
			await renderer.render(png(), BOX),
		];

		// Then: the image it failed on was not decoded on this thread instead
		expect(results).toEqual([preview, null, preview]);
		expect(ask).toHaveBeenCalledTimes(3);
	});

	it("renders on this thread when no worker can be started", async () => {
		// Given
		asked().mockRejectedValue(new Error("No image worker"));

		// When
		const preview = await new ImagePreviewRenderer().render(png(), BOX);

		// Then
		expect([preview?.width, preview?.height]).toEqual([8, 8]);
	});
});
