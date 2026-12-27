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
let childAlive = true;

/** Replaces both OS commands on the built-in module: no real process is listed or signalled. */
function replaceOsCommands(): void {
	childAlive = true;
	const execFile = (file: string, args: string[], _options: unknown, done: (error: null, stdout: string) => void) => {
		const identity = args.at(-1)?.includes("ProcessId=100") === true;
		started.push({ step: identity ? "identity" : "listing", file });
		if (identity) return done(null, "200");
		const rows = [`100 9 200 1 root.exe`, `${process.pid} 1 100 1 senpi.exe`];
		if (childAlive) rows.push("101 100 210 1 child.exe");
		done(null, rows.join("\n"));
	};
	const spawn = (file: string, args: string[]) => {
		started.push({ step: "taskkill", file });
		if (args.includes("101")) childAlive = false;
		const process = new EventEmitter();
		queueMicrotask(() => process.emit("close", 0, null));
		return process;
	};
	vi.spyOn(childProcess, "execFile").mockImplementation(execFile as unknown as typeof childProcess.execFile);
	vi.spyOn(childProcess, "spawn").mockImplementation(spawn as unknown as typeof childProcess.spawn);
	syncBuiltinESMExports();
}

/** One stop of a live root with one descendant: the programs it started, in order. */
async function programsOfOneStop(): Promise<{ step: string; file: string }[]> {
	started.length = 0;
	const child = {
		exitCode: null as number | null,
		signalCode: null as NodeJS.Signals | null,
		kill: () => {
			child.exitCode = 0;
			return true;
		},
	};
	const stop = terminateWindowsTree(
		child as unknown as ChildProcess,
		100,
		"SIGTERM",
		recordWindowsRootIdentity(child, 100),
	);
	await stop.failure;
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
			{ step: "listing", file: cscript },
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
			{ step: "listing", file: "powershell.exe" },
		]);
		expect(programOfSyncListing()).toBe("powershell.exe");
	});
});
