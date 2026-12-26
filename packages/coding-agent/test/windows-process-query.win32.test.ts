import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { readProcessStartMs } from "../src/core/extensions/builtin/terminal/process-start-probe.ts";
import { readProcessStarts } from "../src/modes/rpc/session-held.ts";
import { processStartTimeMs, readProcessIdentity } from "../src/utils/process-identity.ts";
import { windowsProcessCommandLineCommand } from "../src/utils/windows-process-query.ts";

// senpi#3070: the look-ups against real processes. `Get-CimInstance`, which they replace, is the independent answer.
const LOOKUP_MS = 10_000;
const SYSTEM_PID = 4;
const powershell = async (command: string) =>
	(await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command])).stdout.trim();
const cimStart = (pid: number) =>
	powershell(`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToFileTimeUtc()`);

describe.runIf(process.platform === "win32")("Windows process look-ups without a module", () => {
	it.each([process.pid, SYSTEM_PID])("names the same start for pid %s in every look-up", async (pid) => {
		// The same text, not only the same time: records an older build wrote are compared as text in places.
		const identity = await cimStart(pid);
		expect(await readProcessIdentity(pid, "win32", LOOKUP_MS)).toEqual({ kind: "present", identity });
		const started = processStartTimeMs(identity);
		expect(await readProcessStartMs(pid)).toBe(started);
		expect((await readProcessStarts())?.get(pid)).toBe(started);
	});

	it("tells an ended process from a running one, and reads a command line", async () => {
		const child = spawn(process.execPath, ["-e", "process.stdin.resume()", "senpi marker"], {
			stdio: ["pipe", "ignore", "ignore"],
		});
		const pid = child.pid ?? 0;
		expect(await powershell(windowsProcessCommandLineCommand(pid))).toMatch(/^\d+\|.*senpi marker/);
		const exited = once(child, "exit");
		child.stdin.end();
		await exited;
		expect(await readProcessIdentity(pid, "win32", LOOKUP_MS, () => true)).toEqual({ kind: "absent" });
	});
});
