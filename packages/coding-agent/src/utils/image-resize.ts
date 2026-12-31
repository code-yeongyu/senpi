import { Worker } from "node:worker_threads";
import {
	type ImagePreview,
	type ImagePreviewBox,
	type ImageResizeOptions,
	type ResizedImage,
	renderImagePreviewInProcess,
	resizeImageInProcess,
} from "./image-resize-core.ts";
import { downscalePng } from "./png-downscale.ts";

export type { ImagePreview, ImagePreviewBox, ImageResizeOptions, ResizedImage } from "./image-resize-core.ts";
export { imagePreviewSize } from "./image-resize-core.ts";

interface ResizeImageWorkerResponse {
	result?: ResizedImage | null;
	preview?: ImagePreview | null;
	error?: string;
}

function toTransferableBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
	// Transfer detaches the buffer, so transfer a worker-owned copy and leave the
	// caller's bytes intact.
	return new Uint8Array(input);
}

function isResizeImageWorkerResponse(value: unknown): value is ResizeImageWorkerResponse {
	return value !== null && typeof value === "object";
}

function createResizeWorker(workerSpecifier: string | URL): Worker {
	return new Worker(workerSpecifier);
}

async function resizeImageInWorker(
	workerSpecifier: string | URL,
	inputBytes: Uint8Array,
	mimeType: string,
	options?: ImageResizeOptions,
): Promise<ResizedImage | null> {
	const worker = createResizeWorker(workerSpecifier);
	try {
		const inputBytesForWorker = toTransferableBytes(inputBytes);
		return await new Promise<ResizedImage | null>((resolve, reject) => {
			let settled = false;
			const settle = (result: ResizedImage | null): void => {
				if (settled) return;
				settled = true;
				resolve(result);
			};
			const fail = (error: Error): void => {
				if (settled) return;
				settled = true;
				reject(error);
			};

			worker.once("message", (message: unknown) => {
				if (!isResizeImageWorkerResponse(message)) {
					fail(new Error("Invalid image resize worker response"));
					return;
				}
				if (message.error) {
					fail(new Error(message.error));
					return;
				}
				settle(message.result ?? null);
			});
			worker.once("error", fail);
			worker.once("exit", (code) => {
				if (!settled) {
					fail(new Error(`Image resize worker exited with code ${code}`));
				}
			});
			worker.postMessage(
				{
					inputBytes: inputBytesForWorker,
					mimeType,
					options,
				},
				[inputBytesForWorker.buffer],
			);
		});
	} finally {
		void worker.terminate().catch(() => undefined);
	}
}

/**
 * Resize an image to fit within the specified max dimensions and encoded file size.
 * Runs Photon in a worker thread so WASM decoding, resizing, and encoding do not
 * block the TUI event loop. If the worker cannot be loaded (for example in some
 * Bun compiled executable layouts), fall back to in-process resizing so image
 * reads still work.
 */
export async function resizeImage(
	inputBytes: Uint8Array,
	mimeType: string,
	options?: ImageResizeOptions,
): Promise<ResizedImage | null> {
	for (const specifier of workerSpecifiers()) {
		try {
			return await resizeImageInWorker(specifier, inputBytes, mimeType, options);
		} catch {}
	}
	return resizeImageInProcess(inputBytes, mimeType, options);
}

/** Where the worker may be, in the order to try them. */
function workerSpecifiers(): (string | URL)[] {
	const isTypeScriptRuntime = import.meta.url.endsWith(".ts");
	const workerUrl = new URL(
		isTypeScriptRuntime ? "./image-resize-worker.ts" : "./image-resize-worker.js",
		import.meta.url,
	);
	// Bun compiled executables resolve worker entrypoints by string path, not via
	// new URL(..., import.meta.url). Try the string path first under Bun so the
	// release binary uses the embedded worker instead of falling back in-process.
	return typeof process.versions.bun === "string" ? ["./src/utils/image-resize-worker.ts", workerUrl] : [workerUrl];
}

/**
 * Renders previews off the event loop, in one worker for as many as the caller asks before `close`: starting a worker
 * and its Photon costs more than a preview. One request at a time. A place the worker cannot be started from is not
 * tried again, and with none left the previews are rendered in-process.
 */
export class ImagePreviewRenderer {
	private readonly specifiers = workerSpecifiers();
	private worker: Worker | undefined;
	/** Whether a worker started from the first place has answered: that place is then known to work. */
	private answered = false;

	async render(inputBytes: Uint8Array, box: ImagePreviewBox): Promise<ImagePreview | null> {
		while (this.specifiers.length > 0) {
			try {
				const preview = await this.ask(inputBytes, box);
				this.answered = true;
				return preview;
			} catch {
				this.close();
				// A worker that has answered failed on this image, not on where it was started from. The image gets no
				// preview, and the next one a new worker: decoding it here would bring the crash to this thread.
				if (this.answered) return null;
				this.specifiers.shift();
			}
		}
		return (await downscalePng(inputBytes, box)) ?? renderImagePreviewInProcess(inputBytes, box);
	}

	close(): void {
		const worker = this.worker;
		this.worker = undefined;
		if (worker) void worker.terminate().catch(() => undefined);
	}

	private ask(inputBytes: Uint8Array, box: ImagePreviewBox): Promise<ImagePreview | null> {
		const specifier = this.specifiers[0];
		if (specifier === undefined) throw new Error("No image worker");
		this.worker ??= createResizeWorker(specifier);
		const worker = this.worker;
		const bytes = toTransferableBytes(inputBytes);
		// A worker waiting for its next preview does not keep the process from exiting; one at work does.
		worker.ref();
		return new Promise<ImagePreview | null>((resolve, reject) => {
			// Bound a single unresponsive decode, not the time a session's pictures may take together.
			const deadline = setTimeout(() => {
				stop();
				this.close();
				resolve(null);
			}, 30_000);
			const stop = (): void => {
				clearTimeout(deadline);
				worker.unref();
				worker.off("message", onMessage);
				worker.off("error", onError);
				worker.off("exit", onExit);
			};
			const onMessage = (message: unknown): void => {
				stop();
				if (!isResizeImageWorkerResponse(message) || message.error !== undefined) {
					reject(
						new Error(isResizeImageWorkerResponse(message) ? message.error : "Invalid image worker response"),
					);
				} else resolve(message.preview ?? null);
			};
			const onError = (error: Error): void => {
				stop();
				reject(error);
			};
			const onExit = (code: number): void => {
				stop();
				reject(new Error(`Image worker exited with code ${code}`));
			};
			worker.on("message", onMessage);
			worker.on("error", onError);
			worker.on("exit", onExit);
			try {
				worker.postMessage({ inputBytes: bytes, mimeType: "", previewBox: box }, [bytes.buffer]);
			} catch (error) {
				stop();
				reject(error);
			}
		});
	}
}

/**
 * Format a dimension note for resized images.
 * This helps the model understand the coordinate mapping.
 */
export function formatDimensionNote(result: ResizedImage): string | undefined {
	if (!result.wasResized) {
		return undefined;
	}

	const scale = result.originalWidth / result.width;
	return `[Image: original ${result.originalWidth}x${result.originalHeight}, displayed at ${result.width}x${result.height}. Multiply coordinates by ${scale.toFixed(2)} to map to original image.]`;
}
