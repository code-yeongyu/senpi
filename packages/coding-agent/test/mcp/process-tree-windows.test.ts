import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../../../scripts/vitest-temp.ts";
import { type ProcessTreeDeps, reapProcessTree } from "../../src/core/extensions/builtin/mcp/process-tree.ts";

// D-31 (MCP conformance), platform contract: on Windows a stdio server tree ends with `taskkill /T /F`
// (spec 2026-07-28 basic/transports/stdio: Windows termination); POSIX signals reach only the root there.

function host(platform: NodeJS.Platform, alive: (pid: number) => boolean) {
	const execs: Array<{ file: string; args: readonly string[] }> = [];
	const kills: Array<{ pid: number; signal: string | number | undefined }> = [];
	const deps: ProcessTreeDeps = {
		platform,
		execFile: async (file, args) => {
			execs.push({ file, args });
			return { stdout: "" };
		},
		kill: (pid, signal) => {
			kills.push({ pid, signal });
		},
		isAlive: alive,
		listWindowsProcesses: async () => {
			throw new Error("no listing");
		},
	};
	return { deps, execs, kills };
}

describe("process tree reaping on Windows (D-31)", () => {
	it("without a listing ends the whole tree with taskkill /T and sends no POSIX signal", async () => {
		let alive = true;
		const target = host("win32", () => alive);
		target.deps.execFile = async (file, args) => {
			target.execs.push({ file, args });
			alive = false;
			return { stdout: "" };
		};

		await reapProcessTree(99999999, { termWaitMs: 10, killWaitMs: 10 }, target.deps);

		expect(target.execs).toEqual([{ file: "taskkill.exe", args: ["/F", "/T", "/PID", "99999999"] }]);
		expect(target.kills.filter((kill) => typeof kill.signal === "string")).toEqual([]);
	});

	// senpi#9446: PATH may lack System32.
	it("starts taskkill by its full path when that file exists", async () => {
		const root = makeTempDir(join(tmpdir(), "senpi-9446-"));
		const taskkill = join(root, "System32", "taskkill.exe");
		mkdirSync(join(root, "System32"));
		writeFileSync(taskkill, "");
		vi.stubEnv("SystemRoot", root);
		const target = host("win32", () => true);

		await reapProcessTree(99999999, { termWaitMs: 10, killWaitMs: 0 }, target.deps);

		expect(target.execs.map((exec) => exec.file)).toEqual([taskkill]);
	});

	it("does nothing for a root that already exited", async () => {
		const target = host("win32", () => false);

		await reapProcessTree(99999999, { termWaitMs: 10, killWaitMs: 10 }, target.deps);

		expect(target.execs).toEqual([]);
		expect(target.kills).toEqual([]);
	});

	// Without this guard the call is not inert on POSIX: `pgrep -P 1` walks init's whole process tree and
	// signals it. Discovery and signals are injected here, so the case never touches a real process.
	it.each([
		["win32", 1],
		["win32", 0],
		["linux", 1],
		["linux", 0],
		["linux", -5],
	] as const)("on %s never discovers or signals from pid %i", async (platform, pid) => {
		const target = host(platform, () => true);

		await reapProcessTree(pid, { termWaitMs: 10, killWaitMs: 10 }, target.deps);

		expect(target.execs).toEqual([]);
		expect(target.kills).toEqual([]);
	});
});
