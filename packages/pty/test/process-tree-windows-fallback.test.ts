import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { terminateWindowsTree } from "../src/process-tree.ts";

function stopWith(listings: readonly (readonly string[])[], taskkillCode: number) {
	let listing = 0;
	const taskkillCalls: string[][] = [];
	vi.spyOn(childProcess, "execFile").mockImplementation(((
		_file: string,
		_args: readonly string[],
		_options: unknown,
		done: (error: Error | null, stdout: string, stderr: string) => void,
	) => {
		const rows = listings[Math.min(listing, listings.length - 1)] ?? [];
		listing += 1;
		queueMicrotask(() => done(null, rows.join("\n"), ""));
		return {} as childProcess.ChildProcess;
	}) as unknown as typeof childProcess.execFile);
	vi.spyOn(childProcess, "spawn").mockImplementation(((_file: string, args: readonly string[]) => {
		taskkillCalls.push([...args]);
		const process = new EventEmitter();
		queueMicrotask(() => process.emit("close", taskkillCode, null));
		return process as unknown as childProcess.ChildProcess;
	}) as unknown as typeof childProcess.spawn);
	syncBuiltinESMExports();
	const child = {
		exitCode: null as number | null,
		signalCode: null as NodeJS.Signals | null,
		kill: () => {
			child.exitCode = 0;
			return true;
		},
	};
	const stop = terminateWindowsTree(
		child as unknown as childProcess.ChildProcess,
		100,
		"SIGTERM",
		Promise.resolve(200n),
	);
	return { failure: stop.failure, taskkillCalls };
}

const ROOT = "100 9 200 1 root.exe";
const CHILD = "101 100 210 1 child.exe";

beforeEach(() => {
	vi.stubEnv("SystemRoot", undefined);
	vi.stubEnv("SYSTEMROOT", undefined);
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	syncBuiltinESMExports();
});

describe("Windows unowned fallback: taskkill exit codes", () => {
	it("treats exit 128 with an empty next listing as ended, without doubt", async () => {
		const { failure, taskkillCalls } = stopWith([[ROOT, CHILD], [ROOT]], 128);

		expect(await failure).toBeUndefined();
		expect(taskkillCalls).toEqual([["/F", "/PID", "101"]]);
	});

	it("reports doubt naming the program and code 5 when it is still listed after taskkill", async () => {
		const { failure, taskkillCalls } = stopWith([[ROOT, CHILD]], 5);

		const reason = await failure;
		expect(reason).toContain("taskkill.exe exited with code 5");
		expect(reason).toContain("child.exe (101)");
		expect(taskkillCalls).toEqual([["/F", "/PID", "101"]]);
	});
});
