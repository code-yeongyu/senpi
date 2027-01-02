import { resetCapabilitiesCache, setCapabilities } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ToolExecutionImages } from "../src/modes/interactive/components/tool-execution-images.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { getExifOrientation } from "../src/utils/exif-orientation.ts";

function chunk(id: string, claimedSize: number, body: Buffer): Buffer {
	const head = Buffer.alloc(8);
	head.write(id, 0, "latin1");
	head.writeUInt32LE(claimedSize, 4);
	return Buffer.concat([head, body]);
}

function webp(...chunks: Buffer[]): Buffer {
	const body = Buffer.concat([Buffer.from("WEBP", "latin1"), ...chunks]);
	const riff = Buffer.alloc(8);
	riff.write("RIFF", 0, "latin1");
	riff.writeUInt32LE(body.length, 4);
	return Buffer.concat([riff, body]);
}

/** An extended WebP header for a 16x16 canvas that says it carries EXIF data. */
const canvas = chunk("VP8X", 10, Buffer.from([0x08, 0, 0, 0, 15, 0, 0, 15, 0, 0]));
/** A TIFF block whose first directory says orientation 6. */
const tiff = Buffer.from("49492a0008000000010012010300010000000600000000000000", "hex");

// Without the unsigned read, the first two of these make the walk stand still or go back: the test then never ends.
const damaged: [string, Buffer][] = [
	["a chunk that claims 0xFFFFFFF8 bytes", webp(canvas, chunk("ICCP", 0xfffffff8, Buffer.alloc(16, 1)))],
	[
		"a chunk whose size has its top bit set",
		webp(canvas, chunk("ICCP", 0x80000010, Buffer.alloc(16, 1)), chunk("EXIF", tiff.length, tiff)),
	],
	["a chunk that claims more than the file holds", webp(canvas, chunk("ICCP", 4096, Buffer.alloc(16, 1)))],
	["an EXIF chunk cut short", webp(canvas, chunk("EXIF", tiff.length, tiff.subarray(0, 9)))],
];

describe("the orientation of a damaged WebP", () => {
	it.each(damaged)("is read as none, and the read ends: %s", (_name, bytes) => {
		expect(getExifOrientation(bytes)).toBe(1);
	});

	it("is still read from a sound file", () => {
		const sound = webp(canvas, chunk("ICCP", 16, Buffer.alloc(16, 1)), chunk("EXIF", tiff.length, tiff));

		expect(getExifOrientation(sound)).toBe(6);
	});
});

describe("the card of a tool that returned a damaged WebP", () => {
	beforeAll(() => {
		initTheme("dark");
	});
	afterEach(() => {
		resetCapabilitiesCache();
	});

	it.each(damaged)("is made at once: %s", (_name, bytes) => {
		// Given
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const images = new ToolExecutionImages(() => {});

		// When
		images.updateResult({
			content: [{ type: "image", data: bytes.toString("base64"), mimeType: "image/webp" }],
			isError: false,
		});

		// Then: it renders, whatever it shows for a picture nothing can decode
		expect(Array.isArray(images.render(80))).toBe(true);
		images.dispose();
	});
});
