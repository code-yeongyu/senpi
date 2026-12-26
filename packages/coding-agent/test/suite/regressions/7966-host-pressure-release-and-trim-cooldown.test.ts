import { describe, expect, it } from "vitest";
import { HostMemorySampler } from "../../../src/modes/rpc/host-memory-sampler.ts";
import {
	MAX_BUSY_TRIM_INTERVAL_MS,
	TRIM_GROWTH_BYTES,
	ZeroSessionTrimmer,
} from "../../../src/modes/rpc/host-zero-session-trim.ts";

// senpi#7966: busy-host GC trim cooldown must be bounded (not unbounded lastPauseMs * 100),
// and memory pressure must release resident session memory before triggering full GC.

describe("senpi#7966 bounded busy-host trim cooldown and pre-trim session memory release", () => {
	it("caps busy-host trim cooldown at MAX_BUSY_TRIM_INTERVAL_MS and invokes onBeforeTrim before collect()", () => {
		let nowMs = 1_000_000;
		let monoMs = 0;
		let footprintBytes = 1024 * 1024 * 1024;
		const order: string[] = [];
		const trimmer = new ZeroSessionTrimmer({
			emit: () => {},
			sessions: () => 2,
			now: () => nowMs,
			monotonicNow: () => monoMs,
			readFootprint: () => ({ bytes: footprintBytes, measure: "rss" }),
			onBeforeTrim: () => {
				order.push("release");
			},
			collect: () => {
				order.push("collect");
				// Simulate a heavy 5-second GC pause (unbounded 5000 * 100 = 500s without cap!)
				monoMs += 5_000;
				return true;
			},
		});

		// First busy trim after +2 GiB growth
		footprintBytes += TRIM_GROWTH_BYTES;
		trimmer.sampled(footprintBytes);
		expect(order).toEqual(["release", "collect"]);
		// Complete pending report tick
		nowMs += 1_000;
		trimmer.check();

		// Advance past MAX_BUSY_TRIM_INTERVAL_MS (120s), well below unbounded 500s (5000 * 100)
		nowMs += MAX_BUSY_TRIM_INTERVAL_MS;
		footprintBytes += TRIM_GROWTH_BYTES;
		trimmer.sampled(footprintBytes);
		expect(order).toEqual(["release", "collect", "release", "collect"]);
	});

	it("invokes onPressure every time footprint stays above threshold so host observers can nudge session release", () => {
		const pressures: boolean[] = [];
		const sampler = new HostMemorySampler({
			emit: () => {},
			sessions: () => 1,
			onPressure: (p) => pressures.push(p),
			log: () => {},
			readFootprint: () => ({ bytes: 5000 * 1024 * 1024, measure: "rss" }),
			readRssBytes: () => 5000 * 1024 * 1024,
			readKernels: () => [],
			readMainHeap: () => 500 * 1024 * 1024,
		});
		sampler.sample();
		expect(pressures).toEqual([true]);
	});
});
