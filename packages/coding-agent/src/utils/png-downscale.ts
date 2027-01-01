/**
 * Scales a PNG down as its rows arrive from the decompressor, without ever holding the decoded picture: a 1467x2000
 * screenshot is 11.7 MB decoded, and decoding it in Photon costs 60 MB of WebAssembly memory that only goes away with
 * the worker it runs in. Here two rows of the source and one of the result are in memory at a time, and the work is
 * spread over the decompressor's chunks, so the event loop is not held.
 *
 * Only what a screenshot is: 8 bits a channel, truecolour with or without alpha, not interlaced. Anything else
 * answers null and goes the general way.
 */
import { createDeflate, createInflate, type Inflate } from "node:zlib";
import { type ImagePreview, type ImagePreviewBox, imagePreviewSize } from "./image-resize-core.ts";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const COLOR_RGB = 2;
const COLOR_RGBA = 6;
const INFLATE_CHUNK_BYTES = 256 * 1024;
/** No screenshot is wider. A header that claims more is damaged, and a row of its width could not be allocated. */
const MAX_WIDTH_PX = 65_535;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
	let value = index;
	for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
	return value >>> 0;
});

function crc32(...parts: readonly Uint8Array[]): number {
	let crc = 0xffffffff;
	for (const part of parts) {
		for (let index = 0; index < part.length; index++)
			crc = (CRC_TABLE[(crc ^ (part[index] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(data.length, 0);
	head.write(type, 4, "latin1");
	const tail = Buffer.alloc(4);
	tail.writeUInt32BE(crc32(head.subarray(4), data), 0);
	return Buffer.concat([head, data, tail]);
}

interface PngSource {
	readonly width: number;
	readonly height: number;
	readonly channels: 3 | 4;
	/** The compressed picture, in the pieces the file holds it in. */
	readonly data: readonly Buffer[];
}

function readPng(bytes: Buffer): PngSource | null {
	if (bytes.length < 33 || !bytes.subarray(0, 8).equals(SIGNATURE)) return null;
	let source: Omit<PngSource, "data"> | undefined;
	const data: Buffer[] = [];
	for (let at = 8; at + 12 <= bytes.length;) {
		const length = bytes.readUInt32BE(at);
		const type = bytes.toString("latin1", at + 4, at + 8);
		const body = bytes.subarray(at + 8, at + 8 + length);
		if (body.length !== length) return null;
		if (type === "IHDR") {
			const colorType = body[9];
			// Bit depth 8, deflate, adaptive filtering, no interlace.
			if (length !== 13 || body[8] !== 8 || body[10] !== 0 || body[11] !== 0 || body[12] !== 0) return null;
			if (colorType !== COLOR_RGB && colorType !== COLOR_RGBA) return null;
			source = {
				width: body.readUInt32BE(0),
				height: body.readUInt32BE(4),
				channels: colorType === COLOR_RGB ? 3 : 4,
			};
		} else if (type === "tRNS" || type === "eXIf" || type === "acTL") {
			// A colour that stands for transparency would be averaged into its neighbours; a picture that says how it
			// is rotated, or holds more than one frame, is read by the general decoder.
			return null;
		} else if (type === "IDAT") data.push(body);
		else if (type === "IEND") break;
		at += 12 + length;
	}
	if (!source || source.width === 0 || source.height === 0 || data.length === 0) return null;
	if (source.width > MAX_WIDTH_PX) return null;
	return { ...source, data };
}

/** Undoes a row's filter in place; `previous` is the row above, already unfiltered. False for an unknown filter. */
function unfilter(filter: number, row: Uint8Array, previous: Uint8Array, channels: number): boolean {
	switch (filter) {
		case 0:
			return true;
		case 1:
			for (let index = channels; index < row.length; index++)
				row[index] = ((row[index] ?? 0) + (row[index - channels] ?? 0)) & 0xff;
			return true;
		case 2:
			for (let index = 0; index < row.length; index++)
				row[index] = ((row[index] ?? 0) + (previous[index] ?? 0)) & 0xff;
			return true;
		case 3:
			for (let index = 0; index < row.length; index++) {
				const left = index >= channels ? (row[index - channels] ?? 0) : 0;
				row[index] = ((row[index] ?? 0) + ((left + (previous[index] ?? 0)) >> 1)) & 0xff;
			}
			return true;
		case 4:
			for (let index = 0; index < row.length; index++) {
				const left = index >= channels ? (row[index - channels] ?? 0) : 0;
				const up = previous[index] ?? 0;
				const upLeft = index >= channels ? (previous[index - channels] ?? 0) : 0;
				const estimate = left + up - upLeft;
				const toLeft = Math.abs(estimate - left);
				const toUp = Math.abs(estimate - up);
				const toUpLeft = Math.abs(estimate - upLeft);
				const predicted = toLeft <= toUp && toLeft <= toUpLeft ? left : toUp <= toUpLeft ? up : upLeft;
				row[index] = ((row[index] ?? 0) + predicted) & 0xff;
			}
			return true;
		default:
			return false;
	}
}

/**
 * Averages the source rows that fall on one row of the result. Each result pixel is the mean of a whole box of source
 * pixels, so nothing is skipped; colour is weighted by alpha, so a transparent pixel adds no colour.
 */
class RowAverager {
	private readonly channels: number;
	private readonly width: number;
	/** The source column each result column starts at, and one past the last. */
	private readonly starts: Uint32Array;
	private readonly sums: Float64Array;
	private rows = 0;

	constructor(sourceWidth: number, width: number, channels: number) {
		this.channels = channels;
		this.width = width;
		this.starts = Uint32Array.from({ length: width + 1 }, (_, column) => Math.floor((column * sourceWidth) / width));
		this.sums = new Float64Array(width * 4);
	}

	add(row: Uint8Array): void {
		const { channels, starts, sums } = this;
		for (let column = 0; column < this.width; column++) {
			const end = (starts[column + 1] ?? 0) * channels;
			let red = 0;
			let green = 0;
			let blue = 0;
			let alpha = 0;
			for (let at = (starts[column] ?? 0) * channels; at < end; at += channels) {
				const opacity = channels === 4 ? (row[at + 3] ?? 0) : 255;
				red += (row[at] ?? 0) * opacity;
				green += (row[at + 1] ?? 0) * opacity;
				blue += (row[at + 2] ?? 0) * opacity;
				alpha += opacity;
			}
			const sum = column * 4;
			sums[sum] = (sums[sum] ?? 0) + red;
			sums[sum + 1] = (sums[sum + 1] ?? 0) + green;
			sums[sum + 2] = (sums[sum + 2] ?? 0) + blue;
			sums[sum + 3] = (sums[sum + 3] ?? 0) + alpha;
		}
		this.rows++;
	}

	/** The finished row with its filter byte, and a clean slate for the next. */
	take(): Buffer {
		const { channels, starts, sums } = this;
		const out = Buffer.alloc(1 + this.width * channels);
		for (let column = 0; column < this.width; column++) {
			const sum = column * 4;
			const alpha = sums[sum + 3] ?? 0;
			const at = 1 + column * channels;
			if (alpha > 0) {
				out[at] = Math.round((sums[sum] ?? 0) / alpha);
				out[at + 1] = Math.round((sums[sum + 1] ?? 0) / alpha);
				out[at + 2] = Math.round((sums[sum + 2] ?? 0) / alpha);
			}
			if (channels === 4) {
				const pixels = ((starts[column + 1] ?? 0) - (starts[column] ?? 0)) * this.rows;
				out[at + 3] = Math.round(alpha / pixels);
			}
		}
		sums.fill(0);
		this.rows = 0;
		return out;
	}
}

/**
 * `png` as a PNG no larger than `box`, or null when it is not a picture this reads (the caller then asks Photon) or
 * its data is damaged.
 */
export async function downscalePng(
	png: Uint8Array,
	box: ImagePreviewBox,
	createInflateStream: () => Inflate = () => createInflate({ chunkSize: INFLATE_CHUNK_BYTES }),
): Promise<ImagePreview | null> {
	const source = readPng(Buffer.from(png.buffer, png.byteOffset, png.byteLength));
	if (!source) return null;
	const size = imagePreviewSize(source.width, source.height, box);
	const stride = source.width * source.channels;
	const averager = new RowAverager(source.width, size.width, source.channels);
	/** The source row each result row starts at, and one past the last. */
	const rowStart = (row: number): number => Math.floor((row * source.height) / size.height);

	const inflate = createInflateStream();
	const deflate = createDeflate();
	const compressed: Buffer[] = [];
	deflate.on("data", (part: Buffer) => compressed.push(part));

	let current = new Uint8Array(stride);
	let previous = new Uint8Array(stride);
	let filter = -1;
	let filled = 0;
	let sourceRow = 0;
	let resultRow = 0;
	let damaged = false;
	let inflateFailed = false;
	const finishRow = (): void => {
		if (sourceRow >= source.height || !unfilter(filter, current, previous, source.channels)) {
			damaged = true;
			inflate.destroy();
			return;
		}
		averager.add(current);
		sourceRow++;
		if (sourceRow === rowStart(resultRow + 1)) {
			deflate.write(averager.take());
			resultRow++;
		}
		[current, previous] = [previous, current];
		filter = -1;
		filled = 0;
	};
	inflate.on("data", (part: Buffer) => {
		for (let at = 0; at < part.length && !damaged;) {
			if (filter === -1) {
				filter = part[at++] ?? 0;
				continue;
			}
			const taken = Math.min(stride - filled, part.length - at);
			current.set(part.subarray(at, at + taken), filled);
			filled += taken;
			at += taken;
			if (filled === stride) finishRow();
		}
	});

	const inflated = new Promise<boolean>((resolve) => {
		inflate.on("end", () => resolve(true));
		inflate.on("error", () => {
			inflateFailed = true;
			resolve(false);
		});
		inflate.on("close", () => resolve(false));
	});
	for (const part of source.data) {
		if (damaged || inflateFailed || inflate.destroyed) break;
		// The row is parsed in the data callback of this write. Wait for it, or the next chunk is
		// written before the damage is known. Also settle on error/close so corrupt deflate bytes
		// cannot hang this loop.
		await new Promise<void>((resolve) => {
			let settled = false;
			const done = (): void => {
				if (settled) return;
				settled = true;
				inflate.off("error", onError);
				inflate.off("close", done);
				resolve();
			};
			const onError = (): void => {
				inflateFailed = true;
				done();
			};
			inflate.once("error", onError);
			inflate.once("close", done);
			inflate.write(part, (error) => {
				if (error) inflateFailed = true;
				done();
			});
		});
	}
	const stopped = damaged || inflateFailed || inflate.destroyed;
	// A damaged file has nothing left to finish. Close it instead of reading the rest.
	if (stopped) {
		if (!inflate.destroyed) inflate.destroy();
	} else {
		inflate.end();
	}
	const whole = !stopped && (await inflated) && sourceRow === source.height && resultRow === size.height;
	if (!whole) {
		deflate.destroy();
		return null;
	}
	const deflated = new Promise<boolean>((resolve) => {
		deflate.on("end", () => resolve(true));
		deflate.on("error", () => resolve(false));
		deflate.on("close", () => resolve(false));
	});
	deflate.end();
	if (!(await deflated)) return null;

	const header = Buffer.alloc(13);
	header.writeUInt32BE(size.width, 0);
	header.writeUInt32BE(size.height, 4);
	header[8] = 8;
	header[9] = source.channels === 3 ? COLOR_RGB : COLOR_RGBA;
	const result = Buffer.concat([
		SIGNATURE,
		chunk("IHDR", header),
		chunk("IDAT", Buffer.concat(compressed)),
		chunk("IEND", Buffer.alloc(0)),
	]);
	return { png: result, width: size.width, height: size.height };
}
