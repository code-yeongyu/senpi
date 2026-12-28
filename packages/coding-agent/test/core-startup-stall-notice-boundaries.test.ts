// The rpc startup stall notice measures from arming even on a clock that does not start at zero, and its real timer is unref'd.
import { describe, expect, it, vi } from "vitest";
import { armStartupStallNotice, type StartupStallClock } from "../src/core/startup-stall-notice.ts";

describe("the startup stall notice clock and timer", () => {
	it("reports seconds since arming when the clock starts away from zero", () => {
		let now = 5_000;
		let pending: (() => void) | undefined;
		const clock: StartupStallClock = {
			now: () => now,
			schedule: (callback, delayMs) => {
				const at = now + delayMs;
				pending = () => {
					now = at;
					callback();
				};
				return () => {
					pending = undefined;
				};
			},
		};
		const lines: string[] = [];
		armStartupStallNotice({
			deadlineMs: 10_000,
			label: "senpi rpc",
			lastPhase: () => undefined,
			write: (line) => lines.push(line),
			clock,
		});

		pending?.();

		expect(lines).toEqual(["senpi rpc: startup has not finished after 10s; no startup phase has completed yet\n"]);
	});

	it("unrefs its real timer so it never keeps the process alive", () => {
		const handle = setTimeout(() => {}, 0);
		const unref = vi.spyOn(handle, "unref");
		const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(() => handle);
		try {
			armStartupStallNotice({
				deadlineMs: 10_000,
				label: "senpi rpc",
				lastPhase: () => undefined,
				write: () => {},
			});
		} finally {
			clearTimeout(handle);
			spy.mockRestore();
		}

		expect(unref).toHaveBeenCalledTimes(1);
	});
});
