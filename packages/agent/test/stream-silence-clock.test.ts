import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTransportLiveness } from "../src/stream-keepalive.ts";
import { watchTransportSilence } from "../src/transport-silence.ts";

const BOUND_MS = 60_000;
const HOUR_MS = 3_600_000;

/** Sets the wall clock, as an NTP correction or the resume of a virtual machine does; timers and elapsed time go on. */
const stepWallClock = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe("silence of a provider stream when the wall clock is set", () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	it.each([
		["forward", HOUR_MS],
		["back", -HOUR_MS],
	])("ends a request after exactly one bound without bytes, the clock set %s", (_direction, step) => {
		const expired = vi.fn();
		const watch = watchTransportSilence({ timeoutMs: BOUND_MS, onExpire: expired, onStatus: undefined });
		vi.advanceTimersByTime(BOUND_MS - 1_000);
		watch.activity();
		stepWallClock(step);
		vi.advanceTimersByTime(BOUND_MS - 1);
		expect(expired).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(expired).toHaveBeenCalledTimes(1);
	});

	it("reports the start of the silence on the wall clock that is shown now", () => {
		const statuses: Array<number | undefined> = [];
		const watch = watchTransportSilence({
			timeoutMs: undefined,
			onExpire: () => {},
			onStatus: ({ silentSince }) => statuses.push(silentSince),
		});
		stepWallClock(-HOUR_MS);
		vi.advanceTimersByTime(15_000);
		expect(statuses).toEqual([Date.now() - 15_000]);
		watch.dispose();
	});

	it.each([HOUR_MS, -HOUR_MS])(
		"extends a wait by the time since the last keep-alive, the clock set by %i ms",
		(step) => {
			const liveness = createTransportLiveness(10 * BOUND_MS);
			liveness.noteActivity();
			stepWallClock(step);
			vi.advanceTimersByTime(100);
			expect(liveness.onSilenceDeadline(BOUND_MS)).toEqual({ kind: "extend", delayMs: BOUND_MS - 100 });
			vi.advanceTimersByTime(BOUND_MS);
			expect(liveness.onSilenceDeadline(BOUND_MS)).toEqual({ kind: "expire" });
		},
	);
});
