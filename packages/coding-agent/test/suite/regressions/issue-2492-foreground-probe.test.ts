import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownsForegroundTerminal } from "../../../src/modes/interactive/terminal-foreground.ts";

vi.mock("node:child_process", { spy: true });
vi.mock("node:fs", { spy: true });

// senpi#2492: an inconclusive probe must not stop the job again on every fg.
describe("resuming without procfs", () => {
	beforeEach(() => {
		vi.stubGlobal(
			"process",
			Object.create(process, { platform: { value: "linux" }, stdin: { value: { isTTY: true } } }),
		);
		vi.mocked(readFileSync).mockImplementationOnce(() => {
			throw new Error("procfs unavailable");
		});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.clearAllMocks();
	});

	it.each([
		{ probe: "failed", status: 1, stdout: "", resume: true },
		{ probe: "unavailable or timed out", status: null, stdout: "", resume: true },
		{ probe: "incomplete", status: 0, stdout: "42", resume: true },
		{ probe: "no controlling terminal", status: 0, stdout: "42 -1", resume: true },
		{ probe: "foreground", status: 0, stdout: " 42  42\n", resume: true },
		{ probe: "background", status: 0, stdout: " 42  51\n", resume: false },
	])("ps: $probe → resume=$resume", ({ status, stdout, resume }) => {
		vi.mocked(spawnSync).mockReturnValueOnce({ pid: 1, output: [], stdout, stderr: "", status, signal: null });
		const result = ownsForegroundTerminal();
		expect(readFileSync).toHaveBeenCalledWith("/proc/self/stat", "utf8");
		expect(spawnSync).toHaveBeenCalledOnce();
		expect(result).toBe(resume);
	});
});
