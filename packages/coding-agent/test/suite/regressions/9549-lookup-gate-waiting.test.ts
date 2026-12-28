import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lookupGate } from "../../../src/core/extensions/builtin/moved-path-guard/lookup-gate.ts";

// senpi#9549: a call has no limit of its own any more, so a lookup that waits for its place must always hear back.
describe("lookups that wait for the one in flight (#9549)", () => {
	const release: Array<() => void> = [];
	const lookup = () => new Promise<string>((resolve) => release.push(() => resolve("answered")));

	beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
	afterEach(async () => {
		// The gate belongs to the whole realm, so the next test needs it free.
		while (release.length > 0) {
			release.shift()?.();
			await vi.advanceTimersByTimeAsync(300);
		}
		vi.useRealTimers();
	});

	it("sends the ones behind to the helper when the next in line hangs", async () => {
		const gate = lookupGate();
		await gate.run("/first", lookup);
		const next = gate.run("/hangs", lookup);
		const behind = [gate.run("/a", lookup), gate.run("/b", lookup)];

		release.shift()?.();
		await next;
		await vi.advanceTimersByTimeAsync(300);

		// Undefined means: ask the helper.
		const late = "still waiting";
		expect(await Promise.all(behind.map((each) => Promise.race([each, Promise.resolve().then(() => late)])))).toEqual(
			[undefined, undefined],
		);
	});
});
