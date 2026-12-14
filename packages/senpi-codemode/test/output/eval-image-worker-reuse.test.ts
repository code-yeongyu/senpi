import type * as WorkerThreads from "node:worker_threads";
import { beforeEach, describe, expect, it, vi } from "vitest";

const workers = vi.hoisted(() => ({ spawned: 0, live: new Set<object>() }));

vi.mock("node:worker_threads", async (importOriginal) => {
	const original = await importOriginal<typeof WorkerThreads>();
	class CountingWorker extends original.Worker {
		constructor(...args: ConstructorParameters<typeof original.Worker>) {
			super(...args);
			workers.spawned++;
			workers.live.add(this);
			this.once("exit", () => workers.live.delete(this));
		}
	}
	return { ...original, Worker: CountingWorker };
});

import { EvalOutputCollector } from "../../src/tool/image.ts";

// Solid-color RGB PNGs: 8x8, 16x4, and 4x16.
const DISPLAYED = [
	"iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAD0lEQVR42mPgwgEYhpYEAO7mB4G3K0TcAAAAAElFTkSuQmCC",
	"iVBORw0KGgoAAAANSUhEUgAAABAAAAAECAIAAAAI1ii7AAAAD0lEQVR42mOoIBEwDD4NAHbCWgHUN+x6AAAAAElFTkSuQmCC",
	"iVBORw0KGgoAAAANSUhEUgAAAAQAAAAQCAIAAAC+1EmkAAAAD0lEQVR42mP4gAQYhj4HACUXtAEQ+FWoAAAAAElFTkSuQmCC",
];

function collectorWith(imageResizer?: ConstructorParameters<typeof EvalOutputCollector>[0]["imageResizer"]) {
	const collector = new EvalOutputCollector({
		headBytes: 20480,
		maxColumns: 120,
		model: undefined,
		onChunk() {},
		...(imageResizer === undefined ? {} : { imageResizer }),
	});
	for (const dataBase64 of DISPLAYED) collector.display({ type: "display", mimeType: "image/png", dataBase64 });
	return collector;
}

describe("eval display image worker reuse", () => {
	beforeEach(() => {
		workers.spawned = 0;
	});

	it("Given several display images in one cell when it finishes then one resize worker serves them in order and is gone", async () => {
		const output = await collectorWith().finish();

		expect(output.images).toEqual(DISPLAYED.map((data) => ({ type: "image", mimeType: "image/png", data })));
		expect(workers.spawned).toBe(1);
		expect(workers.live.size).toBe(0);
	});

	it("Given a custom image resizer then it sees every image in order and no resize worker is spawned", async () => {
		const imageResizer = vi.fn(async (image: { type: "image"; data: string; mimeType: string }) => ({ image }));

		const output = await collectorWith(imageResizer).finish();

		expect(imageResizer.mock.calls.map(([image]) => image.data)).toEqual(DISPLAYED);
		expect(output.images.map((image) => image.data)).toEqual(DISPLAYED);
		expect(workers.spawned).toBe(0);
	});
});
