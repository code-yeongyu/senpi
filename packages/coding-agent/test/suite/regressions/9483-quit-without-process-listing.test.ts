import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	killTrackedDetachedChildren,
	listTrackedDetachedChildren,
	trackDetachedChildPid,
} from "../../../src/utils/shell.ts";

// senpi#9483: a quit on Windows listed every process through PowerShell before it ended a running command, which could
// take seconds. A command that a job holds ends with the job.
const platform = Object.getOwnPropertyDescriptor(process, "platform");
const started: string[] = [];
beforeEach(() => {
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	vi.spyOn(childProcess, "spawnSync").mockImplementation(((file: string) => {
		started.push(file.split(/[\\/]/).at(-1) ?? file);
		return { status: 0, stdout: "", stderr: "", signal: null, pid: 1, output: [] };
	}) as unknown as typeof childProcess.spawnSync);
	syncBuiltinESMExports();
});
afterEach(() => {
	started.length = 0;
	if (platform) Object.defineProperty(process, "platform", platform);
	vi.restoreAllMocks();
	syncBuiltinESMExports();
});

it("ends a command in a job at once and starts no program for it", () => {
	const endTree = vi.fn();
	trackDetachedChildPid(4_000_001, endTree);
	killTrackedDetachedChildren();
	expect(endTree).toHaveBeenCalledOnce();
	expect(started).toEqual([]);
	expect(listTrackedDetachedChildren()).toEqual([]);
});

it("ends the job before it looks up a command that no job holds", () => {
	trackDetachedChildPid(4_000_002);
	trackDetachedChildPid(4_000_001, () => started.push("job"));
	killTrackedDetachedChildren();
	expect(started.slice(0, 2)).toEqual(["job", "powershell.exe"]);
	expect(listTrackedDetachedChildren()).toEqual([]);
});
