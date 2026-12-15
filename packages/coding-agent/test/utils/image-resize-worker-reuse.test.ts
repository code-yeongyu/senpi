import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as core from "../../src/utils/image-resize-core.ts";
import { resizeImageInProcess } from "../../src/utils/image-resize-core.ts";
import { type ImageResizeWorker, resizeImage, withImageResizeWorker } from "../../src/utils/image-resize.ts";

const workers = { spawned: 0, live: new Set<Worker>() };
function trackWorker(worker: Worker): void {
	workers.spawned++;
	workers.live.add(worker);
	worker.once("exit", () => workers.live.delete(worker));
}

function png(base64: string): Uint8Array {
	return new Uint8Array(Buffer.from(base64, "base64"));
}

// Solid-color RGB PNGs: 8x8, 64x64 (resized down to 16x16), and 32x16.
const IMAGES = [
	{
		bytes: png("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAD0lEQVR42mPgwgEYhpYEAO7mB4G3K0TcAAAAAElFTkSuQmCC"),
		options: undefined,
	},
	{
		bytes: png(
			"iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAS0lEQVR42u3PMQ0AAAwDoMqu/ErYvQQckD4XAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAYHLAABQgUuKz/slAAAAAElFTkSuQmCC",
		),
		options: { maxWidth: 16, maxHeight: 16 },
	},
	{
		bytes: png(
			"iVBORw0KGgoAAAANSUhEUgAAACAAAAAQCAIAAAD4YuoOAAAAG0lEQVR42mP4QGPAMGrBqAWjFoxaMGrBULAAAAXioEwRZS5RAAAAAElFTkSuQmCC",
		),
		options: undefined,
	},
];
const UNDECODABLE = new Uint8Array(Buffer.from("not an image at all"));

async function inProcessResults(): Promise<Array<Awaited<ReturnType<typeof resizeImageInProcess>>>> {
	const results = [];
	for (const image of IMAGES) results.push(await resizeImageInProcess(image.bytes, "image/png", image.options));
	vi.mocked(resizeImageInProcess).mockClear();
	return results;
}

describe("withImageResizeWorker", () => {
	beforeEach(() => {
		workers.spawned = 0;
		process.on("worker", trackWorker);
		vi.spyOn(core, "resizeImageInProcess");
	});

	afterEach(() => {
		process.off("worker", trackWorker);
		vi.restoreAllMocks();
	});

	it("Given several images resized concurrently in one scope then one worker serves them in call order and is terminated", async () => {
		const expected = await inProcessResults();

		const results = await withImageResizeWorker((worker) =>
			Promise.all(IMAGES.map((image) => resizeImage(image.bytes, "image/png", image.options, worker))),
		);

		expect(results).toEqual(expected);
		expect(results[1]).toMatchObject({ wasResized: true, width: 16, height: 16 });
		expect(workers.spawned).toBe(1);
		expect(resizeImageInProcess).not.toHaveBeenCalled();
		expect(workers.live.size).toBe(0);
	});

	it("Given a null resize result then that worker is retired and the next image gets a fresh one", async () => {
		const expected = await inProcessResults();

		const results = await withImageResizeWorker(async (worker) => [
			await resizeImage(IMAGES[0].bytes, "image/png", undefined, worker),
			await resizeImage(UNDECODABLE, "image/png", undefined, worker),
			await resizeImage(IMAGES[2].bytes, "image/png", undefined, worker),
		]);

		expect(results).toEqual([expected[0], null, expected[2]]);
		expect(workers.spawned).toBe(2);
		expect(resizeImageInProcess).not.toHaveBeenCalled();
		expect(workers.live.size).toBe(0);
	});

	it("Given the idle worker dies between images then the next image gets a fresh worker instead of hanging", async () => {
		const expected = await inProcessResults();

		const results = await withImageResizeWorker(async (worker) => {
			const first = await resizeImage(IMAGES[0].bytes, "image/png", undefined, worker);
			await Promise.all([...workers.live].map((live) => live.terminate()));
			return [first, await resizeImage(IMAGES[2].bytes, "image/png", undefined, worker)];
		});

		expect(results).toEqual([expected[0], expected[2]]);
		expect(workers.spawned).toBe(2);
		expect(resizeImageInProcess).not.toHaveBeenCalled();
		expect(workers.live.size).toBe(0);
	});

	it("Given the scope throws after resizing then the worker is still terminated and the error propagates", async () => {
		await expect(
			withImageResizeWorker(async (worker) => {
				await resizeImage(IMAGES[0].bytes, "image/png", undefined, worker);
				throw new Error("cell failed");
			}),
		).rejects.toThrow("cell failed");

		expect(workers.spawned).toBe(1);
		expect(workers.live.size).toBe(0);
	});

	it("Given the worker escapes its scope then a late resize rejects without spawning a worker", async () => {
		const escaped: { worker?: ImageResizeWorker } = {};
		await withImageResizeWorker(async (worker) => {
			escaped.worker = worker;
		});

		expect(escaped.worker).toBeDefined();
		await expect(resizeImage(IMAGES[0].bytes, "image/png", undefined, escaped.worker)).rejects.toThrow(
			"after its scope ended",
		);

		expect(workers.spawned).toBe(0);
		expect(workers.live.size).toBe(0);
	});

	it("Given workers cannot accept messages then each entrypoint is tried once and every image resizes in-process", async () => {
		const expected = await inProcessResults();
		const send = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(() => {
			throw new Error("worker unavailable");
		});

		const results = await withImageResizeWorker(async (worker) => {
			const resized = [];
			for (const image of IMAGES) resized.push(await resizeImage(image.bytes, "image/png", image.options, worker));
			return resized;
		});

		expect(results).toEqual(expected);
		expect(send).toHaveBeenCalledTimes(typeof process.versions.bun === "string" ? 2 : 1);
		expect(workers.live.size).toBe(0);
		expect(resizeImageInProcess).toHaveBeenCalledTimes(IMAGES.length);
	});

	it("Given a single resizeImage call then it uses its own worker and terminates it", async () => {
		const [expected] = await inProcessResults();

		await expect(resizeImage(IMAGES[0].bytes, "image/png")).resolves.toEqual(expected);

		expect(workers.spawned).toBe(1);
		expect(resizeImageInProcess).not.toHaveBeenCalled();
		expect(workers.live.size).toBe(0);
	});
});
