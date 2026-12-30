import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCellDimensions, type ImageDimensions } from "@earendil-works/pi-tui";
import { type ImagePreviewBox, ImagePreviewRenderer } from "../../../utils/image-resize.ts";
import { downscalePng } from "../../../utils/png-downscale.ts";

/**
 * A tool's picture as the transcript shows it: a PNG no larger than the cells it is drawn in.
 *
 * A screenshot reaches a card at the size the model reads (up to 2000 px a side: megabytes of base64, and 10-16 MiB
 * once a terminal decodes it), and is then drawn in a box of 60 cells. Keeping and sending that original made every
 * card with a picture cost megabytes for the whole session, and made a terminal's image store (32 MiB in Doriterm)
 * overflow after three pictures. A card keeps a preview instead, and not in memory either: the bytes are in one file
 * of this process and are read back when the card is painted.
 */
export class StoredImagePreview {
	readonly widthPx: number;
	readonly heightPx: number;
	private readonly offset: number;
	private readonly length: number;
	/** The bytes themselves when the file could not take them. */
	private readonly memory: Uint8Array | undefined;

	constructor(size: ImageDimensions, at: { offset: number; length: number } | Uint8Array) {
		this.widthPx = size.widthPx;
		this.heightPx = size.heightPx;
		if (at instanceof Uint8Array) {
			this.memory = at;
			this.offset = 0;
			this.length = at.byteLength;
		} else {
			this.offset = at.offset;
			this.length = at.length;
		}
	}

	/** Whether the bytes are in this object, not in the file: such a preview is freed with the card that holds it. */
	get inMemory(): boolean {
		return this.memory !== undefined;
	}

	base64(): string | undefined {
		if (this.memory) return Buffer.from(this.memory).toString("base64");
		return pack.read(this.offset, this.length)?.toString("base64");
	}
}

/**
 * The previews of this process, appended to one file that is unlinked as soon as it is open: the descriptor keeps the
 * bytes readable whatever happens to the temporary directory, and the file is gone with the process without a cleanup.
 * Where an open file cannot be unlinked (Windows) it is removed at exit. Reads are synchronous on purpose: a card that
 * scrolls back into view paints its picture in that same frame, and a read of a few hundred kilobytes that the
 * operating system still caches takes well under a millisecond.
 */
/** The file stops growing here, some thousand previews in; later ones stay in memory with their card. */
const MAX_PACK_BYTES = 1024 * 1024 * 1024;

class PreviewPack {
	private descriptor: number | null | undefined;
	private size = 0;

	append(bytes: Uint8Array): { offset: number; length: number } | undefined {
		const descriptor = this.open();
		if (descriptor === null || this.size + bytes.byteLength > MAX_PACK_BYTES) return undefined;
		try {
			const offset = this.size;
			let written = 0;
			while (written < bytes.byteLength) {
				written += writeSync(descriptor, bytes, written, bytes.byteLength - written, offset + written);
			}
			this.size = offset + bytes.byteLength;
			return { offset, length: bytes.byteLength };
		} catch {
			// A full disk: what is already in the file stays readable.
			return undefined;
		}
	}

	read(offset: number, length: number): Buffer | undefined {
		if (typeof this.descriptor !== "number") return undefined;
		try {
			const bytes = Buffer.allocUnsafe(length);
			let read = 0;
			while (read < length) {
				const count = readSync(this.descriptor, bytes, read, length - read, offset + read);
				if (count === 0) return undefined;
				read += count;
			}
			return bytes;
		} catch {
			return undefined;
		}
	}

	private open(): number | null {
		if (this.descriptor !== undefined) return this.descriptor;
		try {
			const path = join(tmpdir(), `senpi-image-previews-${process.pid}-${Date.now().toString(36)}`);
			const descriptor = openSync(path, "wx+", 0o600);
			this.descriptor = descriptor;
			try {
				unlinkSync(path);
			} catch {
				process.once("exit", () => {
					try {
						closeSync(descriptor);
						unlinkSync(path);
					} catch {}
				});
			}
		} catch {
			this.descriptor = null;
		}
		return this.descriptor ?? null;
	}
}

interface PreviewJob {
	readonly data: string;
	readonly box: ImagePreviewBox;
	readonly done: (preview: StoredImagePreview | undefined) => void;
	cancelled: boolean;
}

/** Makes the previews one at a time, the newest request first: a resumed session asks for its whole transcript at once, and its end is what is on screen. */
/** How long the image worker waits for another preview before it is closed. */
const WORKER_IDLE_MS = 2000;

class PreviewQueue {
	private readonly jobs: PreviewJob[] = [];
	/** Previews by the image they were made from and the box they fit, so a rebuilt transcript makes none again. */
	private readonly known = new Map<string, StoredImagePreview>();
	private draining = false;
	/** The worker of the last run of previews, kept while more may follow, and what closes it. */
	private renderer: ImagePreviewRenderer | undefined;
	private idle: ReturnType<typeof setTimeout> | undefined;

	request(data: string, box: ImagePreviewBox, done: PreviewJob["done"]): () => void {
		const job: PreviewJob = { data, box, done, cancelled: false };
		this.jobs.push(job);
		if (!this.draining) void this.drain();
		return () => {
			job.cancelled = true;
		};
	}

	keep(data: string, size: ImageDimensions): StoredImagePreview {
		const key = keyOf(data, "as-is");
		const known = this.known.get(key);
		if (known) return known;
		const stored = store(Buffer.from(data, "base64"), size);
		this.remember(key, stored);
		return stored;
	}

	private async drain(): Promise<void> {
		this.draining = true;
		clearTimeout(this.idle);
		this.renderer ??= new ImagePreviewRenderer();
		const renderer = this.renderer;
		try {
			for (let job = this.jobs.pop(); job !== undefined; job = this.jobs.pop()) {
				// Input and frames go between two previews.
				await new Promise<void>((resolve) => setImmediate(resolve));
				if (job.cancelled) continue;
				// A picture that cannot be handled, whatever the reason, gets no preview: the ones queued behind it must
				// not be left waiting for a run that ended on it.
				const preview = await this.previewOf(job, renderer).catch(() => undefined);
				if (!job.cancelled) job.done(preview);
			}
		} finally {
			this.draining = false;
			// A turn's screenshots arrive one by one: closing the worker after each started a new one for the next, and a
			// worker with its decoder costs more to start than a preview to make.
			this.idle = setTimeout(() => {
				this.renderer = undefined;
				renderer.close();
			}, WORKER_IDLE_MS);
			this.idle.unref();
		}
	}

	private async previewOf(job: PreviewJob, renderer: ImagePreviewRenderer): Promise<StoredImagePreview | undefined> {
		const key = keyOf(job.data, `${job.box.maxWidth}x${job.box.maxHeight}`);
		const known = this.known.get(key);
		if (known) return known;
		const bytes = Buffer.from(job.data, "base64");
		// A screenshot is scaled here, row by row. Any other picture is decoded whole, in the image worker.
		const rendered =
			(await downscalePng(bytes, job.box)) ?? (await renderer.render(bytes, job.box).catch(() => null));
		if (!rendered) return undefined;
		const stored = store(rendered.png, { widthPx: rendered.width, heightPx: rendered.height });
		this.remember(key, stored);
		return stored;
	}

	/** Only a preview in the file is kept for later cards: one in memory would stay here after its card is gone. */
	private remember(key: string, stored: StoredImagePreview): void {
		if (!stored.inMemory) this.known.set(key, stored);
	}
}

function keyOf(data: string, variant: string): string {
	return `${createHash("sha256").update(data, "latin1").digest("hex")}:${variant}`;
}

function store(png: Uint8Array, size: ImageDimensions): StoredImagePreview {
	return new StoredImagePreview(size, pack.append(png) ?? png);
}

const pack = new PreviewPack();
const queue = new PreviewQueue();

/** A terminal that reports its cells in points draws them on twice the pixels; no cell is taken to be narrower than this. */
const MIN_CELL_WIDTH_PX = 16;
/** A preview's longer side at most: about 10 MiB decoded, a third of the smallest image store a terminal has. */
const MAX_PREVIEW_SIDE_PX = 1600;

/** The pixels a picture drawn `maxWidthCells` wide can use: as many across as down, like the cells an `Image` gives it. */
export function imagePreviewBox(maxWidthCells: number): ImagePreviewBox {
	const cellWidth = Math.max(MIN_CELL_WIDTH_PX, getCellDimensions().widthPx);
	const side = Math.min(MAX_PREVIEW_SIDE_PX, Math.max(1, Math.floor(maxWidthCells)) * cellWidth);
	return { maxWidth: side, maxHeight: side };
}

/** `done` gets the preview, or undefined when none could be made. Returns the cancel. */
export function requestImagePreview(
	data: string,
	box: ImagePreviewBox,
	done: (preview: StoredImagePreview | undefined) => void,
): () => void {
	return queue.request(data, box, done);
}

export function keepImageAsPreview(data: string, size: ImageDimensions): StoredImagePreview {
	return queue.keep(data, size);
}
