import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { processImage } from "../src/utils/image-process.ts";
import type { ToolResultContent } from "../src/utils/tool-result-images.ts";
import { normalizeToolResultImages } from "../src/utils/tool-result-images.ts";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function pngChunk(type: string, body: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header.writeUInt32BE(body.length, 0);
	header.write(type, 4, "ascii");
	const checksum = Buffer.alloc(4);
	checksum.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), body])), 0);
	return Buffer.concat([header, body, checksum]);
}

/** Build an 8-bit grayscale PNG of arbitrary dimensions without pulling in an encoder. */
function createPng(width: number, height: number): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 0; // color type: grayscale
	const raw = Buffer.alloc((width + 1) * height);
	for (let row = 0; row < height; row++) {
		raw.fill(row % 256, row * (width + 1) + 1, (row + 1) * (width + 1));
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw)),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

function readPngDimensions(base64Data: string): { width: number; height: number } {
	const buffer = Buffer.from(base64Data, "base64");
	return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function createTinyBmp1x1Red24bpp(): Buffer {
	const buffer = Buffer.alloc(58);
	buffer.write("BM", 0, "ascii");
	buffer.writeUInt32LE(buffer.length, 2);
	buffer.writeUInt32LE(54, 10);
	buffer.writeUInt32LE(40, 14);
	buffer.writeInt32LE(1, 18);
	buffer.writeInt32LE(1, 22);
	buffer.writeUInt16LE(1, 26);
	buffer.writeUInt16LE(24, 28);
	buffer.writeUInt32LE(0, 30);
	buffer.writeUInt32LE(4, 34);
	buffer[56] = 0xff;
	return buffer;
}

function imageBlock(bytes: Buffer, mimeType: string): ToolResultContent {
	return { type: "image", data: bytes.toString("base64"), mimeType };
}

/** What normalizing did before it could tell an unchanged image from its header: every image decoded and compared. */
async function normalizedByDecoding(
	content: ToolResultContent[],
	options?: Parameters<typeof normalizeToolResultImages>[1],
): Promise<ToolResultContent[]> {
	const normalized: ToolResultContent[] = [];
	let changed = false;
	for (const block of content) {
		if (block.type !== "image") {
			normalized.push(block);
			continue;
		}
		const processed = await processImage(Buffer.from(block.data, "base64"), block.mimeType, {
			autoResizeImages: options?.autoResizeImages ?? true,
			resizeOptions: options?.resizeOptions,
		});
		const same =
			!processed.ok ||
			(processed.data === block.data && processed.mimeType === block.mimeType && processed.hints.length === 0);
		if (same) {
			normalized.push(block);
			continue;
		}
		normalized.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
		if (processed.hints.length > 0) normalized.push({ type: "text", text: processed.hints.join("\n") });
		changed = true;
	}
	return changed ? normalized : content;
}

describe("an image that normalizing leaves as it is", () => {
	const png = createPng(64, 48);
	const canonical = png.toString("base64");
	const header = png.subarray(0, 33);
	const blocks: Record<string, ToolResultContent> = {
		"a PNG within the limits": imageBlock(png, "image/png"),
		"a PNG wider than the limit": imageBlock(createPng(2400, 20), "image/png"),
		"a PNG taller than the limit": imageBlock(createPng(20, 2400), "image/png"),
		"a PNG labelled as a JPEG": imageBlock(png, "image/jpeg"),
		"a type written another way": imageBlock(png, "image/PNG"),
		"a type that is an alias": imageBlock(png, "image/jpg"),
		"a type with a parameter": imageBlock(png, "image/png; charset=binary"),
		"base64 with a line break": {
			type: "image",
			data: `${canonical.slice(0, 40)}\n${canonical.slice(40)}`,
			mimeType: "image/png",
		},
		"base64 without its padding": { type: "image", data: TINY_PNG_BASE64.replace(/=+$/, ""), mimeType: "image/png" },
		"base64 with stray bits in its last character": {
			type: "image",
			data: TINY_PNG_BASE64.replace("gg==", "gh=="),
			mimeType: "image/png",
		},
		"url-safe base64": {
			type: "image",
			data: canonical.replaceAll("+", "-").replaceAll("/", "_"),
			mimeType: "image/png",
		},
		"a PNG header with nothing a decoder reads after it": imageBlock(
			Buffer.concat([header, Buffer.alloc(300, 7)]),
			"image/png",
		),
		"bytes that are no PNG": imageBlock(Buffer.alloc(300, 9), "image/png"),
		"a BMP": imageBlock(createTinyBmp1x1Red24bpp(), "image/bmp"),
		"no data": { type: "image", data: "", mimeType: "image/png" },
	};
	const optionSets: Record<string, Parameters<typeof normalizeToolResultImages>[1]> = {
		"default limits": undefined,
		"resizing off": { autoResizeImages: false },
		"a width limit below the height limit": { resizeOptions: { maxWidth: 60, maxHeight: 200 } },
		"a height limit below the width limit": { resizeOptions: { maxWidth: 200, maxHeight: 40 } },
		"a size limit the image exceeds": { resizeOptions: { maxBytes: canonical.length } },
		"a size limit one above the image": { resizeOptions: { maxBytes: canonical.length + 1 } },
	};

	it.each(Object.keys(optionSets).flatMap((options) => Object.keys(blocks).map((block) => [block, options] as const)))(
		"gives what decoding and comparing it gave: %s, %s",
		async (blockName, optionsName) => {
			// Given
			const content: ToolResultContent[] = [
				{ type: "text", text: "before" },
				blocks[blockName] as ToolResultContent,
			];
			const options = optionSets[optionsName];

			// When
			const result = await normalizeToolResultImages(content, options);
			const expected = await normalizedByDecoding(content, options);

			// Then
			expect(result === content).toBe(expected === content);
			expect(result).toEqual(expected);
		},
	);

	it.each([
		["with resizing on", undefined],
		["with resizing off", { autoResizeImages: false }],
	] as const)("is not decoded: %s", async (_name, options) => {
		// Given
		const content: ToolResultContent[] = [imageBlock(createPng(1200, 900), "image/png")];
		const decoded = vi.spyOn(Buffer, "from");

		// When
		const result = await normalizeToolResultImages(content, options);
		const whole = decoded.mock.calls.filter(([value]) => typeof value === "string" && value.length > 32).length;
		decoded.mockRestore();

		// Then
		expect(result).toBe(content);
		expect(whole).toBe(0);
	});
});

describe("normalizeToolResultImages", () => {
	it("returns the original array when there are no image blocks", async () => {
		const content: ToolResultContent[] = [{ type: "text", text: "no images here" }];

		expect(await normalizeToolResultImages(content)).toBe(content);
	});

	it("returns the original array when images are already within limits", async () => {
		const content: ToolResultContent[] = [
			{ type: "text", text: "screenshot" },
			{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
		];

		expect(await normalizeToolResultImages(content)).toBe(content);
	});

	it("resizes oversized images and reports the original dimensions", async () => {
		const content: ToolResultContent[] = [imageBlock(createPng(2400, 4800), "image/png")];

		const normalized = await normalizeToolResultImages(content);

		expect(normalized).not.toBe(content);
		expect(normalized).toHaveLength(2);
		const image = normalized[0];
		expect(image.type).toBe("image");
		if (image.type !== "image") return;
		const { width, height } = readPngDimensions(image.data);
		expect(width).toBeLessThanOrEqual(2000);
		expect(height).toBeLessThanOrEqual(2000);
		const note = normalized[1];
		expect(note.type).toBe("text");
		if (note.type !== "text") return;
		expect(note.text).toContain("original 2400x4800");
	});

	it("leaves oversized images alone when auto-resize is disabled", async () => {
		const content: ToolResultContent[] = [imageBlock(createPng(2400, 4800), "image/png")];

		const normalized = await normalizeToolResultImages(content, { autoResizeImages: false });

		expect(normalized).toBe(content);
	});

	it("converts unsupported image formats even when auto-resize is disabled", async () => {
		const content: ToolResultContent[] = [imageBlock(createTinyBmp1x1Red24bpp(), "image/bmp")];

		const normalized = await normalizeToolResultImages(content, { autoResizeImages: false });

		expect(normalized).not.toBe(content);
		expect(normalized[0]).toMatchObject({ type: "image", mimeType: "image/png" });
		expect(normalized[1]).toMatchObject({
			type: "text",
			text: "[Image converted from image/bmp to image/png.]",
		});
	});

	it("keeps undecodable images instead of dropping tool output", async () => {
		const content: ToolResultContent[] = [{ type: "image", data: "bm90LWFuLWltYWdl", mimeType: "image/png" }];

		expect(await normalizeToolResultImages(content)).toBe(content);
	});

	it("preserves surrounding text blocks and their order", async () => {
		const content: ToolResultContent[] = [
			{ type: "text", text: "before" },
			imageBlock(createPng(2400, 100), "image/png"),
			{ type: "text", text: "after" },
		];

		const normalized = await normalizeToolResultImages(content);

		expect(normalized.map((block) => block.type)).toEqual(["text", "image", "text", "text"]);
		expect(normalized[0]).toEqual({ type: "text", text: "before" });
		expect(normalized[3]).toEqual({ type: "text", text: "after" });
	});
});
