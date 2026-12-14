import type * as WorkerThreads from "node:worker_threads";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ImageResizeCore from "../../src/utils/image-resize-core.ts";

const workers = vi.hoisted(() => ({
	attempts: 0,
	spawned: 0,
	live: new Set<{ terminate(): Promise<number> }>(),
	failSpawn: false,
}));

// A pass-through Worker that counts spawns and tracks liveness; its exit listener is registered before
// terminate() is awaited, so a resolved terminate() means the worker has already left `live`.
vi.mock("node:worker_threads", async (importOriginal) => {
	const original = await importOriginal<typeof WorkerThreads>();
	class CountingWorker extends original.Worker {
		constructor(...args: ConstructorParameters<typeof original.Worker>) {
			workers.attempts++;
			if (workers.failSpawn) throw new Error("worker entrypoint unavailable");
			super(...args);
			workers.spawned++;
			workers.live.add(this);
			this.once("exit", () => workers.live.delete(this));
		}
	}
	return { ...original, Worker: CountingWorker };
});

vi.mock("../../src/utils/image-resize-core.ts", async (importOriginal) => {
	const original = await importOriginal<typeof ImageResizeCore>();
	return { ...original, resizeImageInProcess: vi.fn(original.resizeImageInProcess) };
});

import { resizeImageInProcess } from "../../src/utils/image-resize-core.ts";
import { type ImageResizeWorker, resizeImage, withImageResizeWorker } from "../../src/utils/image-resize.ts";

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
		workers.attempts = 0;
		workers.spawned = 0;
		workers.failSpawn = false;
		vi.mocked(resizeImageInProcess).mockClear();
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

		expect(workers.attempts).toBe(0);
		expect(workers.live.size).toBe(0);
	});

	it("Given no worker entrypoint loads then each one is tried once per scope and every image resizes in-process", async () => {
		const expected = await inProcessResults();
		workers.failSpawn = true;

		const results = await withImageResizeWorker(async (worker) => {
			const resized = [];
			for (const image of IMAGES) resized.push(await resizeImage(image.bytes, "image/png", image.options, worker));
			return resized;
		});

		expect(results).toEqual(expected);
		expect(workers.attempts).toBe(typeof process.versions.bun === "string" ? 2 : 1);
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
