import { Worker } from "node:worker_threads";
import { type ImageResizeOptions, type ResizedImage, resizeImageInProcess } from "./image-resize-core.ts";

export type { ImageResizeOptions, ResizedImage } from "./image-resize-core.ts";

type WorkerResizeOutcome =
	| { readonly available: true; readonly result: ResizedImage | null }
	| { readonly available: false };

export interface ImageResizeWorker {
	resize(inputBytes: Uint8Array, mimeType: string, options?: ImageResizeOptions): Promise<WorkerResizeOutcome>;
}

interface ResizeImageWorkerResponse {
	result?: ResizedImage | null;
	error?: string;
}

/** The worker answered with an error: the worker loaded, but this image failed inside it. */
class ResizeWorkerReplyError extends Error {
	readonly name = "ResizeWorkerReplyError";
}

function toTransferableBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
	// Transfer detaches the buffer, so transfer a worker-owned copy and leave the
	// caller's bytes intact.
	return new Uint8Array(input);
}

function isResizeImageWorkerResponse(value: unknown): value is ResizeImageWorkerResponse {
	return value !== null && typeof value === "object";
}

function workerSpecifiers(): Array<string | URL> {
	const isTypeScriptRuntime = import.meta.url.endsWith(".ts");
	const workerUrl = new URL(
		isTypeScriptRuntime ? "./image-resize-worker.ts" : "./image-resize-worker.js",
		import.meta.url,
	);
	// Bun compiled executables resolve worker entrypoints by string path, not via
	// new URL(..., import.meta.url). Try the string path first under Bun so the
	// release binary uses the embedded worker instead of falling back in-process.
	// Outside the binary the string path resolves against the cwd and fails, so a
	// scope drops it after the first failure instead of retrying per image.
	return typeof process.versions.bun === "string" ? ["./src/utils/image-resize-worker.ts", workerUrl] : [workerUrl];
}

function requestResize(
	worker: Worker,
	inputBytes: Uint8Array,
	mimeType: string,
	options: ImageResizeOptions | undefined,
): Promise<ResizedImage | null> {
	const inputBytesForWorker = toTransferableBytes(inputBytes);
	return new Promise<ResizedImage | null>((resolve, reject) => {
		const cleanup = (): void => {
			worker.off("message", onMessage);
			worker.off("error", onError);
			worker.off("exit", onExit);
		};
		const onMessage = (message: unknown): void => {
			cleanup();
			if (!isResizeImageWorkerResponse(message)) {
				reject(new ResizeWorkerReplyError("Invalid image resize worker response"));
				return;
			}
			if (message.error) {
				reject(new ResizeWorkerReplyError(message.error));
				return;
			}
			resolve(message.result ?? null);
		};
		const onError = (error: Error): void => {
			cleanup();
			reject(error);
		};
		const onExit = (code: number): void => {
			cleanup();
			reject(new Error(`Image resize worker exited with code ${code}`));
		};
		worker.on("message", onMessage);
		worker.on("error", onError);
		worker.on("exit", onExit);
		try {
			worker.postMessage({ inputBytes: inputBytesForWorker, mimeType, options }, [inputBytesForWorker.buffer]);
		} catch (error) {
			cleanup();
			reject(error);
		}
	});
}

/**
 * Run `fn` with one Photon resize worker that `resizeImage(..., worker)` reuses
 * across images, and terminate it when `fn` settles, also when `fn` throws.
 * Requests are serialized, so results keep call order, and a request made after
 * `fn` settled rejects. A worker that returned null or an error, or died while
 * idle, is retired before the next request (its decoder may be left poisoned).
 * A worker entrypoint that fails to load is dropped for the rest of the scope;
 * when none loads, requests report the worker unavailable so `resizeImage`
 * falls back in-process.
 */
export async function withImageResizeWorker<T>(fn: (worker: ImageResizeWorker) => Promise<T>): Promise<T> {
	const specifiers = workerSpecifiers();
	const terminations = new Set<Promise<unknown>>();
	let worker: Worker | undefined;
	let queue: Promise<unknown> = Promise.resolve();
	let closed = false;

	const stop = (target: Worker): void => {
		if (worker === target) worker = undefined;
		terminations.add(target.terminate().catch(() => undefined));
	};

	const spawn = (specifier: string | URL): Worker => {
		const spawned = new Worker(specifier);
		spawned.once("exit", () => {
			if (worker === spawned) worker = undefined;
		});
		spawned.on("error", () => stop(spawned));
		return spawned;
	};

	const resizeInWorker = async (
		inputBytes: Uint8Array,
		mimeType: string,
		options: ImageResizeOptions | undefined,
	): Promise<WorkerResizeOutcome> => {
		while (specifiers.length > 0) {
			let current: Worker | undefined;
			try {
				current = worker ??= spawn(specifiers[0]);
				const result = await requestResize(current, inputBytes, mimeType, options);
				if (result === null) stop(current);
				return { available: true, result };
			} catch (error) {
				if (current !== undefined) stop(current);
				if (error instanceof ResizeWorkerReplyError) break;
				specifiers.shift();
			}
		}
		return { available: false };
	};

	const scope: ImageResizeWorker = {
		resize(inputBytes, mimeType, options) {
			if (closed) return Promise.reject(new Error("Image resize worker used after its scope ended"));
			const next = queue.then(() => resizeInWorker(inputBytes, mimeType, options));
			queue = next.catch(() => undefined);
			return next;
		},
	};

	try {
		return await fn(scope);
	} finally {
		closed = true;
		await queue;
		if (worker !== undefined) stop(worker);
		await Promise.all(terminations);
	}
}

/**
 * Resize an image to fit within the specified max dimensions and encoded file size.
 * Runs Photon in a worker thread so WASM decoding, resizing, and encoding do not
 * block the TUI event loop. If the worker cannot be loaded (for example in some
 * Bun compiled executable layouts), fall back to in-process resizing so image
 * reads still work. Pass the worker of a `withImageResizeWorker` scope to resize
 * several images through one worker; without it the call uses its own worker.
 */
export async function resizeImage(
	inputBytes: Uint8Array,
	mimeType: string,
	options?: ImageResizeOptions,
	worker?: ImageResizeWorker,
): Promise<ResizedImage | null> {
	const outcome =
		worker === undefined
			? await withImageResizeWorker((scoped) => scoped.resize(inputBytes, mimeType, options))
			: await worker.resize(inputBytes, mimeType, options);
	return outcome.available ? outcome.result : resizeImageInProcess(inputBytes, mimeType, options);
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
