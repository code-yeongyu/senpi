import childProcess, { type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { windowsTreeKillArgs } from "../runtime/windows-process-tree.mjs";
import { recordWindowsRootIdentity, terminateWindowsTree } from "../src/process-tree.ts";

const started: { step: string; file: string }[] = [];

/** Replaces both OS commands on the built-in module: no real process is listed or signalled. */
function replaceOsCommands(): void {
	const execFile = (file: string, args: string[], _options: unknown, done: (error: null, stdout: string) => void) => {
		const identity = args.at(-1)?.includes("ProcessId=100") === true;
		started.push({ step: identity ? "identity" : "listing", file });
		done(null, identity ? "200" : "100 9 200 root.exe\n101 100 210 child.exe");
	};
	const spawn = (file: string) => {
		started.push({ step: "taskkill", file });
		return new EventEmitter();
	};
	vi.spyOn(childProcess, "execFile").mockImplementation(execFile as unknown as typeof childProcess.execFile);
	vi.spyOn(childProcess, "spawn").mockImplementation(spawn as unknown as typeof childProcess.spawn);
	syncBuiltinESMExports();
}

/** One stop of a live root with one descendant: the programs it started, in order. */
async function programsOfOneStop(): Promise<{ step: string; file: string }[]> {
	started.length = 0;
	await new Promise<void>((resolve) => {
		const child: Pick<ChildProcess, "exitCode" | "signalCode" | "kill"> = {
			exitCode: null,
			signalCode: null,
			// The owned handle is signalled last, after taskkill was started.
			kill: () => {
				resolve();
				return true;
			},
		};
		terminateWindowsTree(child, 100, "SIGTERM", recordWindowsRootIdentity(child, 100));
	});
	return [...started];
}

function programOfSyncListing(): string | undefined {
	let program: string | undefined;
	const run = (file: string) => {
		program = file;
		return { status: 1 };
	};
	windowsTreeKillArgs(100, run as unknown as Parameters<typeof windowsTreeKillArgs>[1]);
	return program;
}

// senpi#9439: a PATH without the PowerShell directory left the children of a stopped session running.
describe("Windows system programs of a tree kill", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "senpi-pty-system-root-"));
		replaceOsCommands();
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		rmSync(root, { recursive: true, force: true });
	});

	// A session worker's copy of process.env is case-sensitive, and Git Bash exports the name in capitals.
	it.each(["SystemRoot", "SYSTEMROOT"])("start by full path when %s names the Windows directory", async (variable) => {
		const cscript = join(root, "System32", "cscript.exe");
		const powershell = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		const taskkill = join(root, "System32", "taskkill.exe");
		mkdirSync(dirname(powershell), { recursive: true });
		for (const file of [cscript, powershell, taskkill]) writeFileSync(file, "");
		vi.stubEnv("SystemRoot", undefined);
		vi.stubEnv(variable, root);

		expect(await programsOfOneStop()).toEqual([
			{ step: "identity", file: cscript },
			{ step: "listing", file: cscript },
			{ step: "taskkill", file: taskkill },
		]);
		expect(programOfSyncListing()).toBe(powershell);
	});

	// senpi#9474: a bare cscript.exe could be a file of the project the session runs in, so PowerShell is asked instead.
	it.each([
		["the file does not exist", true],
		["SystemRoot is unset", false],
	])("start by bare name, but never cscript.exe, when %s", async (_name, set) => {
		vi.stubEnv("SYSTEMROOT", undefined);
		vi.stubEnv("SystemRoot", set ? root : undefined);

		expect(await programsOfOneStop()).toEqual([
			{ step: "identity", file: "powershell.exe" },
			{ step: "listing", file: "powershell.exe" },
			{ step: "taskkill", file: "taskkill.exe" },
		]);
		expect(programOfSyncListing()).toBe("powershell.exe");
	});
});
