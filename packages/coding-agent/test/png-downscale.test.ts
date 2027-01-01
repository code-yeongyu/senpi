import { createInflate, deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { loadPhoton } from "../src/utils/photon.ts";
import { downscalePng } from "../src/utils/png-downscale.ts";

type Pixel = readonly [number, number, number, number];

function chunk(type: string, data: Buffer): Buffer {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(data.length, 0);
	head.write(type, 4, "latin1");
	// The decoders used here do not check a chunk's sum; the result's sums are checked by Photon below.
	return Buffer.concat([head, data, Buffer.alloc(4)]);
}

/** A PNG of `pixel(x, y)`, each row written with the filter `filterOf(y)`, its data cut into `pieces` chunks. */
function encode(
	width: number,
	height: number,
	channels: 3 | 4,
	pixel: (x: number, y: number) => Pixel,
	filterOf: (y: number) => number = () => 0,
	pieces = 1,
	header: { bitDepth?: number; colorType?: number; interlace?: number } = {},
): Buffer {
	const stride = width * channels;
	const raw = Buffer.alloc(height * (stride + 1));
	let above = Buffer.alloc(stride);
	for (let y = 0; y < height; y++) {
		const row = Buffer.alloc(stride);
		for (let x = 0; x < width; x++) row.set(pixel(x, y).slice(0, channels), x * channels);
		const filter = filterOf(y);
		raw[y * (stride + 1)] = filter;
		for (let index = 0; index < stride; index++) {
			const left = index >= channels ? (row[index - channels] ?? 0) : 0;
			const up = above[index] ?? 0;
			const upLeft = index >= channels ? (above[index - channels] ?? 0) : 0;
			const estimate = left + up - upLeft;
			const paeth =
				Math.abs(estimate - left) <= Math.abs(estimate - up) &&
				Math.abs(estimate - left) <= Math.abs(estimate - upLeft)
					? left
					: Math.abs(estimate - up) <= Math.abs(estimate - upLeft)
						? up
						: upLeft;
			const predicted = [0, left, up, (left + up) >> 1, paeth][filter] ?? 0;
			raw[y * (stride + 1) + 1 + index] = ((row[index] ?? 0) - predicted) & 0xff;
		}
		above = row;
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = header.bitDepth ?? 8;
	ihdr[9] = header.colorType ?? (channels === 3 ? 2 : 6);
	ihdr[12] = header.interlace ?? 0;
	const data = deflateSync(raw);
	const size = Math.ceil(data.length / pieces);
	const parts = Array.from({ length: pieces }, (_, index) =>
		chunk("IDAT", data.subarray(index * size, (index + 1) * size)),
	);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		...parts,
		chunk("IEND", Buffer.alloc(0)),
	]);
}

/** The pixels of a PNG this module wrote: one data chunk, every row unfiltered. */
function decode(png: Uint8Array): {
	width: number;
	height: number;
	channels: number;
	at: (x: number, y: number) => number[];
} {
	const bytes = Buffer.from(png);
	const width = bytes.readUInt32BE(16);
	const height = bytes.readUInt32BE(20);
	const channels = bytes[25] === 2 ? 3 : 4;
	const raw = inflateSync(bytes.subarray(41, 41 + bytes.readUInt32BE(33)));
	return {
		width,
		height,
		channels,
		at: (x, y) => [...raw.subarray(y * (width * channels + 1) + 1 + x * channels).subarray(0, channels)],
	};
}

/** `png` with another width in its header. */
function widened(png: Buffer, width: number): Buffer {
	const damaged = Buffer.from(png);
	damaged.writeUInt32BE(width, 16);
	return damaged;
}

const gradient = (x: number, y: number): Pixel => [(x * 7) % 256, (y * 5) % 256, (x + y) % 256, 255];

describe("scaling a PNG down row by row", () => {
	it.each([
		["unfiltered rows", () => 0, 1],
		["every filter in turn", (y: number) => y % 5, 1],
		["data in seven chunks", (y: number) => (y * 3) % 5, 7],
	] as const)("averages each box of pixels: %s", async (_name, filterOf, pieces) => {
		// Given: a 40x30 picture whose result at 10x7.5 -> 10x8 boxes can be computed by hand
		const width = 40;
		const height = 30;
		const png = encode(width, height, 3, gradient, filterOf, pieces);

		// When
		const preview = await downscalePng(png, { maxWidth: 10, maxHeight: 10 });

		// Then
		if (!preview) throw new Error("the picture was not scaled");
		const result = decode(preview.png);
		expect([preview.width, preview.height, result.width, result.height, result.channels]).toEqual([10, 8, 10, 8, 3]);
		const mean = (column: number, row: number, channel: number): number => {
			const [x0, x1] = [Math.floor((column * width) / 10), Math.floor(((column + 1) * width) / 10)];
			const [y0, y1] = [Math.floor((row * height) / 8), Math.floor(((row + 1) * height) / 8)];
			let sum = 0;
			for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) sum += gradient(x, y)[channel] ?? 0;
			return Math.round(sum / ((x1 - x0) * (y1 - y0)));
		};
		for (const [column, row] of [
			[0, 0],
			[9, 7],
			[4, 3],
			[9, 0],
			[0, 7],
		] as const)
			expect(result.at(column, row)).toEqual([mean(column, row, 0), mean(column, row, 1), mean(column, row, 2)]);
	});

	it("weights colour by alpha, so a transparent pixel adds none", async () => {
		// Given: each 2x2 box holds one opaque red pixel and three transparent green ones
		const png = encode(4, 4, 4, (x, y) => (x % 2 === 0 && y % 2 === 0 ? [200, 0, 0, 255] : [0, 255, 0, 0]));

		// When
		const preview = await downscalePng(png, { maxWidth: 2, maxHeight: 2 });

		// Then
		if (!preview) throw new Error("the picture was not scaled");
		expect(decode(preview.png).at(1, 1)).toEqual([200, 0, 0, 64]);
	});

	it("writes a PNG another decoder reads as the same pixels", async () => {
		// Given
		const png = encode(
			300,
			200,
			4,
			(x, y) => [x % 256, y % 256, (x * y) % 256, 255],
			(y) => y % 5,
			3,
		);

		// When
		const preview = await downscalePng(png, { maxWidth: 64, maxHeight: 64 });

		// Then
		if (!preview) throw new Error("the picture was not scaled");
		const photon = await loadPhoton();
		if (!photon) throw new Error("Photon is not available");
		const image = photon.PhotonImage.new_from_byteslice(preview.png);
		const own = decode(preview.png);
		const pixels = image.get_raw_pixels();
		expect([image.get_width(), image.get_height()]).toEqual([64, 43]);
		expect([...pixels.subarray(0, 8)]).toEqual([...own.at(0, 0), ...own.at(1, 0)]);
		expect([...pixels.subarray(pixels.length - 4)]).toEqual(own.at(63, 42));
		image.free();
	});

	it("stops at the first damaged row and frees the unpacker", async () => {
		const extra = 4;
		const png = Buffer.concat([
			encode(8, 8, 3, gradient, (y) => (y === 0 ? 9 : 0)).subarray(0, -12),
			...Array.from({ length: extra }, () => chunk("IDAT", Buffer.alloc(64))),
			chunk("IEND", Buffer.alloc(0)),
		]);
		const inflate = createInflate();
		let writes = 0;
		let freed = false;
		const write = inflate.write.bind(inflate);
		const destroy = inflate.destroy.bind(inflate);
		inflate.write = ((chunk, encoding, callback) => {
			writes++;
			if (typeof encoding === "function") return write(chunk, encoding);
			return write(chunk, encoding as never, callback as never);
		}) as typeof inflate.write;
		inflate.destroy = ((error) => {
			freed = true;
			return destroy(error);
		}) as typeof inflate.destroy;
		expect(await downscalePng(png, { maxWidth: 4, maxHeight: 4 }, () => inflate)).toBeNull();
		expect(writes).toBe(1);
		expect(freed).toBe(true);
	});

	it("does not allocate an unpacker for a non-PNG", async () => {
		let created = 0;
		const notPng = Buffer.from("JFIF, not a PNG, padded to more than the thirty-three bytes of a header");
		expect(
			await downscalePng(notPng, { maxWidth: 4, maxHeight: 4 }, () => {
				created++;
				return createInflate();
			}),
		).toBeNull();
		expect(created).toBe(0);
	});

	it("returns null instead of hanging on corrupt deflate bytes", async () => {
		const ihdr = Buffer.alloc(13);
		ihdr.writeUInt32BE(8, 0);
		ihdr.writeUInt32BE(8, 4);
		ihdr[8] = 8;
		ihdr[9] = 2;
		const png = Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			chunk("IHDR", ihdr),
			chunk("IDAT", Buffer.from([0x78, 0x9c, 0xff, 0xff, 0xff, 0xff])),
			chunk("IEND", Buffer.alloc(0)),
		]);
		expect(await downscalePng(png, { maxWidth: 4, maxHeight: 4 })).toBeNull();
	});

	it.each([
		["sixteen bits a channel", encode(8, 8, 3, gradient, () => 0, 1, { bitDepth: 16 })],
		["a palette", encode(8, 8, 3, gradient, () => 0, 1, { colorType: 3 })],
		["interlaced rows", encode(8, 8, 3, gradient, () => 0, 1, { interlace: 1 })],
		["an unknown row filter", encode(8, 8, 3, gradient, (y) => (y === 5 ? 9 : 0))],
		["data that ends early", encode(8, 8, 3, gradient).subarray(0, 60)],
		[
			"rows that are missing",
			encode(8, 8, 3, gradient, () => 0, 1, {})
				.fill(0, 20, 24)
				.fill(64, 23, 24),
		],
		["no PNG at all", Buffer.from("JFIF, not a PNG, padded to more than the thirty-three bytes of a header")],
		["a width no row could be allocated for", widened(encode(8, 8, 4, gradient), 0x7fffffff)],
		["a picture wider than any screenshot", encode(70_000, 1, 4, gradient)],
	] as const)("leaves a picture it does not read to the general decoder: %s", async (_name, png) => {
		expect(await downscalePng(png, { maxWidth: 4, maxHeight: 4 })).toBeNull();
	});
});
