import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectProcessTree, reapProcessTree } from "../../src/core/extensions/builtin/mcp/process-tree.ts";
import { defaultGroupProbes, sweepGroups } from "../../src/modes/rpc/tool-child/group-ownership.ts";
import {
	linuxStartUtc,
	processIsRunning,
	readProcessIdentity,
	readProcessStartTime,
} from "../../src/utils/process-identity.ts";

// debian-slim, node-slim and similar images have neither `ps` nor `pgrep`. Every lookup must still answer there, or
// the programs it should have ended stay alive without a word.
describe.runIf(process.platform === "linux")("process lookups on a machine without ps and pgrep", () => {
	const started: ChildProcess[] = [];
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		for (const { pid } of started.splice(0)) {
			try {
				process.kill(-(pid ?? 0), "SIGKILL");
			} catch {
				// The test ended the whole group.
			}
		}
	});

	/** A launcher and the server under it, in a group of their own, on a machine without the programs. */
	async function launcherAndServer(): Promise<{ launcher: number; server: number }> {
		const child = spawn("/bin/sh", ["-c", "/bin/sleep 60 & echo $!; wait"], {
			detached: true,
			stdio: ["ignore", "pipe", "ignore"],
		});
		started.push(child);
		const [line] = await once(child.stdout, "data");
		vi.stubEnv("PATH", "/nonexistent");
		return { launcher: child.pid ?? 0, server: Number(String(line)) };
	}

	it("ends an MCP server together with its launcher", async () => {
		const { launcher, server } = await launcherAndServer();

		expect(await collectProcessTree(launcher)).toEqual([launcher, server]);
		await reapProcessTree(launcher, { termWaitMs: 5_000, killWaitMs: 5_000 });

		expect(processIsRunning(server)).toBe(false);
	});

	it("still ends the server it knows where /proc cannot be listed, and says so", async () => {
		const { launcher } = await launcherAndServer();
		const readdir = vi.spyOn(fsPromises, "readdir").mockRejectedValue(new Error("no /proc"));
		syncBuiltinESMExports();
		const logger = { error: vi.fn() };

		await reapProcessTree(launcher, { termWaitMs: 5_000, killWaitMs: 5_000, logger });

		expect(readdir).toHaveBeenCalledWith("/proc");
		expect(processIsRunning(launcher)).toBe(false);
		expect(logger.error).toHaveBeenCalledTimes(1);
	});

	it("sweeps a tool child's group, and never its own", async () => {
		const { launcher, server } = await launcherAndServer();
		const own = await defaultGroupProbes.ownGroup();
		const leaderStart = await readProcessStartTime(launcher);
		const group = (pgid: number) => ({ launchId: String(pgid), pgid, leaderStart, lifetime: "owned" as const });

		const outcomes = await sweepGroups([group(launcher), group(own ?? 0)], { graceMs: 5_000, killWaitMs: 5_000 });

		expect(outcomes.map((outcome) => outcome.verdict)).toEqual(["sweep", "own-group"]);
		expect(processIsRunning(server)).toBe(false);
	});

	// A recovery owner that an older build recorded is compared by this text: one other character reads as "dead".
	it("names the start time in the very text of ps, and nothing for a process that is gone", async () => {
		const byPs = execFileSync("ps", ["-o", "lstart=", "-p", String(process.pid)], {
			encoding: "utf8",
			env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
		});
		const child = spawn("/bin/true");
		await once(child, "exit");
		vi.stubEnv("PATH", "/nonexistent");

		const observed = await readProcessStartTime(process.pid);

		expect(observed).toBe(`${byPs.trim()} UTC`);
		expect(linuxStartUtc(Date.UTC(2026, 11, 8) / 1000, 199)).toBe("Tue Dec  8 00:00:01 2026 UTC");
		expect(await readProcessIdentity(child.pid ?? 0)).toEqual({ kind: "absent" });
	});
});
