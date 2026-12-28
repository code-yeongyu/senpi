import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPermissionRequester, createPermissionSlots } from "../src/kernels/js/permission-slots.mjs";
import { terminateProcessTrees } from "../src/kernels/js/process-tree-host.ts";
import { IdleTimeout } from "../src/timeouts/idle-timeout.ts";
import { RunBudget } from "../src/timeouts/run-budget.ts";

const HOUR_MS = 3_600_000;
const STEPS = [
	["forward", HOUR_MS],
	["back", -HOUR_MS],
] as const;

/** Sets the wall clock, as an NTP correction or the resume of a virtual machine does; timers and elapsed time go on. */
const stepWallClock = (ms: number) => vi.setSystemTime(Date.now() + ms);

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("limits of a cell when the wall clock is set", () => {
	it.each(STEPS)("a run budget ends after its own time, the clock set %s", (_direction, step) => {
		vi.useFakeTimers();
		const exhausted = vi.fn();
		const budget = new RunBudget({ cellId: "cell-1", budgetMs: 2_000, onExhausted: exhausted });
		vi.advanceTimersByTime(500);
		stepWallClock(step);
		budget.pause();
		budget.resume();
		vi.advanceTimersByTime(1_499);
		expect(exhausted).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(exhausted).toHaveBeenCalledTimes(1);
	});

	it.each(STEPS)("the idle limit and the hard limit keep their time, the clock set %s", (_direction, step) => {
		vi.useFakeTimers();
		const [idle, hard] = [vi.fn(), vi.fn()];
		new IdleTimeout({ cellId: "cell-1", timeoutMs: 1_000, onTimeout: idle });
		new IdleTimeout({ cellId: "cell-2", timeoutMs: 9_000, deadlineMs: Date.now() + 2_000, onTimeout: hard });
		stepWallClock(step);
		vi.advanceTimersByTime(999);
		expect(idle).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1_000);
		expect([idle.mock.calls.length, hard.mock.calls.length]).toEqual([1, 0]);
		vi.advanceTimersByTime(1);
		expect(hard).toHaveBeenCalledTimes(1);
	});
});

describe("the wait for a permission answer when the wall clock is set", () => {
	it("never waits longer than its own deadline", () => {
		const realNow = Date.now;
		const waits: (number | undefined)[] = [];
		const client = createPermissionRequester(createPermissionSlots(), {
			deadlineMs: 2_000,
			wake: () => {},
			wait: (_control, _index, _value, ms) => {
				waits.push(ms);
				// Woken without an answer, and an hour earlier than before.
				vi.spyOn(Date, "now").mockImplementation(() => realNow() - HOUR_MS);
				return waits.length === 1 ? "ok" : "timed-out";
			},
		});
		const request = { token: "one", call: { tool: "write" as const, input: { path: "file" } } };
		expect(() => client.check(request)).toThrow("Permission check interrupted or timed out");
		expect(waits).toHaveLength(2);
		expect(Math.max(...waits.map(Number))).toBeLessThanOrEqual(2_000);
	});
});

describe.skipIf(process.platform === "win32")("the grace period of a process that ignores SIGTERM", () => {
	// The worker imports this plain-JS module; .ts files may not import .js, so it is loaded by URL.
	const inWorker = pathToFileURL(join(process.cwd(), "src", "kernels", "js", "process-tree.js")).href;

	it.each(["host", "worker"])(
		"ends in SIGKILL although the clock is set back an hour (%s)",
		async (where) => {
			const retire: typeof terminateProcessTrees =
				where === "host" ? terminateProcessTrees : (await import(inWorker)).terminateProcessTrees;
			const child = spawn("sh", ["-c", "trap '' TERM; echo ready; while :; do sleep 1; done"], {
				stdio: ["ignore", "pipe", "ignore"],
			});
			const ended = once(child, "exit");
			await once(child.stdout, "data");
			const realNow = Date.now;
			let asked = 0;
			vi.spyOn(Date, "now").mockImplementation(() => realNow() - (asked++ === 0 ? 0 : HOUR_MS));

			try {
				const retired = retire([child.pid ?? 0], { graceMs: 100 });
				await Promise.race([retired, ended, new Promise((resolve) => setTimeout(resolve, 5_000))]);
				expect(child.signalCode).toBe("SIGKILL");
			} finally {
				vi.restoreAllMocks();
				child.kill("SIGKILL");
				await ended;
			}
		},
		10_000,
	);
});
