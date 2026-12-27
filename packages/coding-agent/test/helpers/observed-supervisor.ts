/**
 * The exit of a supervisor `ensureHost` started. It detaches the supervisor and returns only its PID, and a PID poll
 * cannot tell a stalled process from a reused PID, nor say what state a stalled one is in (senpi#8004, #8618, #9437).
 */
import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { expect } from "vitest";
import { runBounded } from "../suite/regressions/8345-stall-report-support.ts";
import { waitForFixtureExit } from "./fixture-ready.ts";

/** Runs `start` and returns its result with the child process this very launch spawned under the PID it reports. */
export async function observeSupervisor<T>(
	start: () => Promise<T>,
	pidOf: (started: T) => number,
): Promise<{ readonly started: T; readonly supervisor: ChildProcess }> {
	const children: ChildProcess[] = [];
	const spawns = channel("child_process");
	const observe = (message: unknown) => {
		if (
			typeof message === "object" &&
			message !== null &&
			"process" in message &&
			message.process instanceof ChildProcess
		)
			children.push(message.process);
	};
	spawns.subscribe(observe);
	try {
		const started = await start();
		const supervisor = children.find((child) => child.pid === pidOf(started));
		if (!supervisor) throw new Error("did not observe the predecessor supervisor spawn");
		return { started, supervisor };
	} finally {
		spawns.unsubscribe(observe);
	}
}

/** Waits for the exit event; a supervisor that stays is reported with its own and its children's process states. */
export async function expectSupervisorExit(
	supervisor: ChildProcess,
	{ timeoutMs, signal = null }: { readonly timeoutMs: number; readonly signal?: "SIGKILL" | null },
): Promise<void> {
	const started = performance.now();
	const output = () => `pid=${supervisor.pid} elapsed=${Math.round(performance.now() - started)}ms`;
	try {
		// Also handles an exit already delivered while the client checked the successor.
		await waitForFixtureExit(supervisor, { timeoutMs, output }, "predecessor supervisor");
	} catch (cause) {
		// Diagnostics only: no argv, environment or log contents. A failed probe cannot hide the timeout.
		const states = await runBounded("ps", ["-eo", "pid,ppid,stat,etime"], 2_000).catch(() => "");
		const related = states.split("\n").filter((line) => {
			const [pid, parent] = line.trim().split(/\s+/).map(Number);
			return pid === supervisor.pid || parent === supervisor.pid;
		});
		throw new Error(
			`${output()} predecessor did not exit; PID PPID STAT ELAPSED\n${related.join("\n") || "unavailable"}`,
			{ cause },
		);
	}
	// The watchdog can prove its child gone before the exit event (#3054).
	// An unexpected signal, however, is never a successful drain.
	expect(supervisor.signalCode, output()).toBe(signal);
}
