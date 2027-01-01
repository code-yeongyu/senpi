import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HostParkLedger } from "../../src/modes/rpc/host-park-ledger.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("reserves a claimed profile's replacement slot before another profile can take the host cap", async () => {
	let builds = 0;
	const build = async () => ({ sessionId: `rpc-${++builds}`, durableSessionId: `durable-${builds}` });
	const ledger = new HostParkLedger(async () => {});
	try {
		for (const key of ["a", "b", "c", "d"]) await ledger.park(key, build);
		expect(ledger.take("a")?.sessionId).toBe("rpc-1");
		ledger.finish("a");
		ledger.replace("a", build);
		expect(await ledger.park("e", build)).toBe("full");
		await vi.advanceTimersByTimeAsync(15);
		expect(await ledger.park("a", build)).toBe("already_parked");
		expect(builds).toBe(5);
	} finally {
		await ledger.stop();
	}
});

it("joins a scheduled replacement without building the same profile twice", async () => {
	let builds = 0;
	const build = async () => ({ sessionId: `rpc-${++builds}`, durableSessionId: `durable-${builds}` });
	const ledger = new HostParkLedger(async () => {});
	try {
		await ledger.park("a", build);
		ledger.take("a");
		ledger.finish("a");
		ledger.replace("a", build);
		await ledger.park("a", build);
		await vi.advanceTimersByTimeAsync(15);
		expect(builds).toBe(2);
		expect(await ledger.park("a", build)).toBe("already_parked");
	} finally {
		await ledger.stop();
	}
});

it("starts a replacement build on its own timer, not before it", async () => {
	let builds = 0;
	const build = async () => ({ sessionId: "rpc-" + String(++builds), durableSessionId: "durable-" + String(builds) });
	const ledger = new HostParkLedger(async () => {});
	try {
		await ledger.park("a", build);
		ledger.take("a");
		ledger.finish("a");
		ledger.replace("a", build);
		await vi.advanceTimersByTimeAsync(15 - 1);
		expect(builds).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(builds).toBe(2);
	} finally {
		await ledger.stop();
	}
});

it("reserves the fourth slot for a shared park when owned parks fill their three", async () => {
	let builds = 0;
	const build = async () => ({ sessionId: "rpc-" + String(++builds), durableSessionId: "durable-" + String(builds) });
	const ledger = new HostParkLedger(async () => {});
	try {
		for (const key of ["o1", "o2", "o3"]) await ledger.park(key, build, "a", true);
		expect(await ledger.park("o4", build, "a", true)).toBe("full");
		expect(await ledger.park("shared", build)).toBe("parked");
		expect(builds).toBe(4);
	} finally {
		await ledger.stop();
	}
});
