// senpi#6736: a macOS privacy-protected folder (a screenshot's TemporaryItems staging folder) held a `read` for ~30
// minutes before EPERM, and the session made no progress meanwhile. A FIFO with no writer holds a real open(2) on a
// filesystem-pool thread the same way, so the tools run against the real filesystem with no module mocks.
import { execFileSync } from "node:child_process";
import { constants, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEditTool } from "../../../src/core/tools/edit.ts";
import { createReadTool } from "../../../src/core/tools/read.ts";
import { createWriteTool } from "../../../src/core/tools/write.ts";

/** The issue's bound: a lookup the OS does not answer fails the call in seconds, not minutes. */
const ANSWER_BOUND_MS = 10_000;
/** A held lookup's answer deadline; shorter deadlines (path canonicalization, 2 s) are answered by a FIFO at once. */
const HELD_LOOKUP_DEADLINE_MS = 5_000;

let root: string;
let held: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "senpi-6736-")));
	held = join(root, "Screenshot.png");
	execFileSync("mkfifo", [held]);
	writeFileSync(join(root, "elsewhere.txt"), "still readable");
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	// Answer the held open so its pool thread returns: a writer end opens at once while a reader waits.
	await open(held, constants.O_WRONLY | constants.O_NONBLOCK).then(
		(writer) => writer.close(),
		() => undefined,
	);
	rmSync(root, { recursive: true, force: true });
});

function track(call: Promise<unknown>): { state: "pending" | "resolved" | "rejected"; error?: unknown } {
	const outcome: { state: "pending" | "resolved" | "rejected"; error?: unknown } = { state: "pending" };
	call.then(
		() => {
			outcome.state = "resolved";
		},
		(error: unknown) => {
			outcome.state = "rejected";
			outcome.error = error;
		},
	);
	return outcome;
}

/** Resolves when code arms a timer of at least `minMs`: the deadline a held lookup waits under. */
function deadlineArmed(minMs: number): Promise<void> {
	const fakeSetTimeout = globalThis.setTimeout;
	return new Promise((resolve) => {
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: () => void,
			delay?: number,
			...args: unknown[]
		) => {
			if (delay !== undefined && delay >= minMs) resolve();
			return fakeSetTimeout(handler, delay, ...args);
		}) as typeof setTimeout);
	});
}

describe.skipIf(process.platform === "win32")("senpi#6736: a file tool whose open the OS never answers", () => {
	it.each([
		["read", () => createReadTool(root).execute("call-read", { path: held })],
		["write", () => createWriteTool(root).execute("call-write", { path: held, content: "x" })],
		[
			"edit",
			() => createEditTool(root).execute("call-edit", { path: held, edits: [{ oldText: "a", newText: "b" }] }),
		],
	] as const)("%s fails within the bound while the session loop keeps running", async (_tool, run) => {
		// given: only the deadline timers are faked; the held open is a real one
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const armed = deadlineArmed(HELD_LOOKUP_DEADLINE_MS);

		// when: the tool reaches the open the OS holds
		const outcome = track(run());
		await armed;

		// then: the loop serves other work while a pool thread is held (an unrelated file read completes)
		expect(await readFile(join(root, "elsewhere.txt"), "utf8")).toBe("still readable");
		expect(outcome.state).toBe("pending");

		// and the call fails once the bound passes, naming the path that did not answer
		await vi.advanceTimersByTimeAsync(ANSWER_BOUND_MS);
		expect(outcome.state).toBe("rejected");
		expect(String(outcome.error)).toContain(held);
		expect(String(outcome.error)).toMatch(/did not answer/);
	});
});
