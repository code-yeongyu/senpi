import { existsSync, mkdtempSync, rmSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ensureMonitorStateDir,
	removeMonitorStateDir,
} from "../../../src/core/extensions/builtin/terminal/monitor-state-dir.ts";
import type { TerminalRuntimeSession } from "../../../src/core/extensions/builtin/terminal/runtime-session.ts";
import { stoppedSession } from "../../../src/core/extensions/builtin/terminal/stop-result.ts";
import type { TerminalToolContext } from "../../../src/core/extensions/builtin/terminal/tools/context.ts";
import { createKillBashTool } from "../../../src/core/extensions/builtin/terminal/tools/kill-bash.ts";

// senpi#2883: kill_bash and the monitor-ended sink removed one state dir at the same time, and a failed
// removal replaced the `Killed ...` answer of a watch that had already stopped.

const removals: { paths: string[]; failure: Error | undefined } = { paths: [], failure: undefined };

const MONITOR_ID = "mon_TEST000000000000";

let sessionDir: string;
let terminalDir: string;
let stateDir: string;

beforeEach(async () => {
	sessionDir = mkdtempSync(join(tmpdir(), "senpi-2883-"));
	terminalDir = join(sessionDir, "extensions", "terminal");
	stateDir = await ensureMonitorStateDir(terminalDir, MONITOR_ID);
	removals.paths.length = 0;
	removals.failure = undefined;
	const rm = fsPromises.rm;
	vi.spyOn(fsPromises, "rm").mockImplementation((...args) => {
		removals.paths.push(String(args[0]));
		return removals.failure === undefined ? rm(...args) : Promise.reject(removals.failure);
	});
	syncBuiltinESMExports();
});

afterEach(() => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	rmSync(sessionDir, { recursive: true, force: true });
});

function permissionError(): Error {
	return new Error(`EPERM: operation not permitted, rm '${stateDir}'`);
}

type StopOutcome = "exits" | "survives" | "throws";

function killTool(watch: "file" | "command", outcome: StopOutcome = "exits") {
	const runtime = { exited: false, session: { pid: 4242 } };
	const stop = async () => {
		if (outcome === "throws") throw new Error("stop failed");
		runtime.exited = outcome === "exits";
		return stoppedSession(runtime as unknown as TerminalRuntimeSession);
	};
	return createKillBashTool({
		manager: { get: () => runtime, stop, monitorIdOf: () => MONITOR_ID },
		monitorRegistry: { stopFile: async () => watch === "file", stopRpc: () => false },
		getSessionContext: () => ({ mode: "tui", sessionManager: { getSessionDir: () => sessionDir } }),
	} as unknown as TerminalToolContext);
}

describe("senpi#2883 kill_bash and the monitor state dir", () => {
	it("removes a state dir once when two callers ask at the same time", async () => {
		await Promise.all([
			removeMonitorStateDir(terminalDir, MONITOR_ID),
			removeMonitorStateDir(terminalDir, MONITOR_ID),
		]);

		expect(removals.paths).toEqual([stateDir]);
		expect(existsSync(stateDir)).toBe(false);
	});

	it("tries again when the state dir is removed after a failed removal", async () => {
		removals.failure = permissionError();
		await expect(removeMonitorStateDir(terminalDir, MONITOR_ID)).rejects.toThrow("EPERM");
		removals.failure = undefined;

		await removeMonitorStateDir(terminalDir, MONITOR_ID);

		expect(existsSync(stateDir)).toBe(false);
	});

	it.each(["file", "command"] as const)(
		"reports a stopped %s watch as killed and names the state dir it could not remove",
		async (watch) => {
			removals.failure = permissionError();

			const result = await killTool(watch).execute("call-1", { bash_id: MONITOR_ID });

			const text = result.content.map((part) => part.text).join("");
			expect(result.isError).toBeFalsy();
			expect(text).toContain(`Killed ${MONITOR_ID}.`);
			expect(text).toContain(stateDir);
		},
	);

	it("fails when stopping the watch fails, and keeps its state dir", async () => {
		const tool = killTool("command", "throws");

		await expect(tool.execute("call-1", { bash_id: MONITOR_ID })).rejects.toThrow("stop failed");

		expect(existsSync(stateDir)).toBe(true);
	});

	it("answers with an error when the watch is still running after the stop, and keeps its state dir", async () => {
		const result = await killTool("command", "survives").execute("call-1", { bash_id: MONITOR_ID });

		expect(result.isError).toBe(true);
		expect(result.content.map((part) => part.text).join("")).not.toContain("Killed");

		expect(existsSync(stateDir)).toBe(true);
	});
});
