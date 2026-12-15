// senpi#6736: a macOS privacy-protected folder (a screenshot's TemporaryItems staging folder) held a `read` for ~30
// minutes before EPERM, and the session made no progress meanwhile. The OS holding a lookup instead of answering it is,
// at the filesystem boundary, a call whose promise never settles; every path outside the held folder stays real.
import { vi } from "vitest";

const fsState = vi.hoisted(() => ({ heldPrefix: "", onHeld: undefined as (() => void) | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const hold =
		<A extends unknown[], R>(real: (...args: A) => Promise<R>) =>
		(...args: A): Promise<R> =>
			fsState.heldPrefix !== "" && String(args[0]).startsWith(fsState.heldPrefix)
				? (fsState.onHeld?.(), new Promise<R>(() => {}))
				: real(...args);
	return {
		...actual,
		access: hold(actual.access),
		lstat: hold(actual.lstat),
		mkdir: hold(actual.mkdir),
		open: hold(actual.open),
		readdir: hold(actual.readdir),
		readFile: hold(actual.readFile),
		realpath: hold(actual.realpath),
		stat: hold(actual.stat),
		writeFile: hold(actual.writeFile),
	};
});

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEditTool } from "../../../src/core/tools/edit.ts";
import { createLsTool } from "../../../src/core/tools/ls.ts";
import { createReadTool } from "../../../src/core/tools/read.ts";
import { createWriteTool } from "../../../src/core/tools/write.ts";

/** The issue's bound: a lookup the OS does not answer fails the call in seconds, not minutes. */
const ANSWER_BOUND_MS = 10_000;

let root: string;
let held: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "senpi-6736-")));
	held = join(root, "TemporaryItems");
	mkdirSync(held);
	writeFileSync(join(held, "Screenshot.png"), "not reached");
	writeFileSync(join(root, "elsewhere.txt"), "still readable");
});

afterEach(() => {
	vi.useRealTimers();
	fsState.heldPrefix = "";
	fsState.onHeld = undefined;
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

describe("senpi#6736: a file tool whose filesystem lookup is never answered", () => {
	it.each([
		["read", () => createReadTool(root).execute("call-read", { path: join(held, "Screenshot.png") })],
		["ls", () => createLsTool(root).execute("call-ls", { path: held })],
		["write", () => createWriteTool(root).execute("call-write", { path: join(held, "notes.txt"), content: "x" })],
		[
			"edit",
			() =>
				createEditTool(root).execute("call-edit", {
					path: join(held, "Screenshot.png"),
					edits: [{ oldText: "not", newText: "now" }],
				}),
		],
	] as const)("%s fails within the bound while the session loop keeps running", async (_tool, run) => {
		// given: every lookup under the held folder waits on the OS; only the deadline timers are faked
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		fsState.heldPrefix = held;
		const lookupHeld = new Promise<void>((resolve) => {
			fsState.onHeld = resolve;
		});

		// when: the tool reaches a lookup the OS holds
		const outcome = track(run());
		await lookupHeld;

		// then: the loop serves other work while the lookup is held (an unrelated file read completes)
		expect(await readFile(join(root, "elsewhere.txt"), "utf8")).toBe("still readable");
		expect(outcome.state).toBe("pending");

		// and the call fails once the bound passes, naming the path that did not answer
		await vi.advanceTimersByTimeAsync(ANSWER_BOUND_MS);
		expect(outcome.state).toBe("rejected");
		expect(String(outcome.error)).toContain(held);
		expect(String(outcome.error)).toMatch(/did not answer/);
	});
});
