// The process-wide config reload slot clears its timeout once the reload finishes before the slot bound.
import { describe, expect, it } from "vitest";
import { queueReload } from "../src/core/extensions/builtin/config-reload/reload-queue.ts";
import type { WatchClock } from "../src/core/extensions/builtin/config-reload/watch-engine.ts";

describe("the config reload slot timer", () => {
	it("clears its timeout when the reload finishes before the slot bound", async () => {
		let pending: (() => void) | undefined;
		let cleared = 0;
		const clock: WatchClock = {
			setTimeout: (callback) => {
				pending = callback;
				const handle = setTimeout(() => {}, 0);
				handle.unref();
				return handle;
			},
			clearTimeout: () => {
				cleared += 1;
				pending = undefined;
			},
		};
		let overruns = 0;
		const slot = queueReload(
			async () => {},
			clock,
			() => {
				overruns += 1;
			},
		);
		if (slot === undefined) throw new Error("expected the free reload slot");
		await slot;
		pending?.();

		expect(cleared).toBe(1);
		expect(overruns).toBe(0);
	});
});
