import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { readProcessStartMs } from "../src/core/extensions/builtin/terminal/process-start-probe.ts";
import { readProcessStarts } from "../src/modes/rpc/session-held.ts";
import { processStartTimeMs, readProcessIdentity } from "../src/utils/process-identity.ts";
import { windowsProcessCommandLineCommand } from "../src/utils/windows-process-query.ts";

// senpi#3070: the look-ups against real processes. `Get-CimInstance`, which they replace, is the independent answer.
const LOOKUP_MS = 20_000;
const SYSTEM_PID = 4;
const powershell = async (command: string) =>
	(await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command])).stdout.trim();
const cimStartMs = async (pid: number) =>
	processStartTimeMs(
		await powershell(`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToFileTimeUtc()`),
	);

describe.runIf(process.platform === "win32")("Windows process look-ups without a module", () => {
	it.each([process.pid, SYSTEM_PID])(
		"names the same start for pid %s in every look-up",
		async (pid) => {
			const expected = await cimStartMs(pid);
			expect(expected).toBeGreaterThan(0);
			const identity = await readProcessIdentity(pid, "win32", LOOKUP_MS);
			expect(identity.kind === "present" && processStartTimeMs(identity.identity)).toBe(expected);
			expect(await readProcessStartMs(pid)).toBe(expected);
			expect((await readProcessStarts())?.get(pid)).toBe(expected);
		},
		60_000,
	);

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
	}, 60_000);
});
