import assert from "node:assert";
import { describe, it } from "node:test";
import { FrameScheduler, HOLD_STALL_MS } from "../src/frame-scheduler.ts";

function flushNextTick(): Promise<void> {
	return new Promise((resolve) => process.nextTick(resolve));
}

describe("FrameScheduler", () => {
	it("holds its rate with late timers, and keeps a late frame and the next one apart", async (t) => {
		let now = 1_000;
		let pending: { readonly run: () => void; readonly delay: number } | undefined;
		t.mock.method(performance, "now", () => now);
		t.mock.method(globalThis, "setTimeout", (run: () => void, delay: number) => {
			pending = { run, delay };
			return 1;
		});
		const intervalMs = 1000 / 120;
		const paintedAt: number[] = [];
		const frames = new FrameScheduler(
			{ paint: () => paintedAt.push(now), isBackpressured: () => false, onDrain: () => undefined },
			intervalMs,
		);
		const frame = async (lateMs: number): Promise<void> => {
			frames.request();
			await flushNextTick();
			const timer = pending;
			pending = undefined;
			assert.ok(timer);
			now += timer.delay + lateMs;
			timer.run();
		};

		for (let count = 0; count <= 240; count++) await frame(0.6);
		const elapsed = (paintedAt.at(-1) ?? 0) - (paintedAt[0] ?? 0);
		assert.ok(Math.abs(elapsed - 2_000) < intervalMs, `240 frames at 120 fps took ${elapsed} ms`);

		await frame(7);
		const late = paintedAt.at(-1) ?? 0;
		await frame(0);
		assert.ok((paintedAt.at(-1) ?? 0) - late >= intervalMs / 2 - 0.5);
	});

	it("paints nothing while a hold is out, then one frame for everything requested meanwhile", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		let paints = 0;
		const frames = new FrameScheduler(
			{ paint: () => paints++, isBackpressured: () => false, onDrain: () => undefined },
			8,
		);
		const first = frames.hold();
		const second = frames.hold();

		frames.request();
		frames.requestImmediate();
		await flushNextTick();
		first();
		first();
		t.mock.timers.tick(HOLD_STALL_MS - 1);
		assert.strictEqual(paints, 0);

		second();
		t.mock.timers.tick(8);
		assert.strictEqual(paints, 1);
	});

	it("gives a hold up that is never released, and counts from the last release", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		let paints = 0;
		const frames = new FrameScheduler(
			{ paint: () => paints++, isBackpressured: () => false, onDrain: () => undefined },
			8,
		);
		const released = frames.hold();
		frames.hold();
		frames.request();
		await flushNextTick();

		t.mock.timers.tick(HOLD_STALL_MS - 1);
		released();
		t.mock.timers.tick(HOLD_STALL_MS - 1);
		frames.hold();
		assert.strictEqual(paints, 0);

		t.mock.timers.tick(1);
		t.mock.timers.tick(8);
		assert.strictEqual(paints, 1);
	});
});
