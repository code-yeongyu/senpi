import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const workerPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures", "log-rotation-race-worker.ts");
const WORKERS = 4;
const LINES_PER_WORKER = 400;
const MAX_BYTES = 8 * 1024;

interface WorkerResult {
	written: number;
	dropped: number;
}

const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function logLines(path: string): string[] {
	try {
		return readFileSync(path, "utf8")
			.split("\n")
			.filter((line) => line.length > 0);
	} catch {
		return [];
	}
}

/** Resolves once every file exists: watches the directory first, then checks, so no creation is missed. */
function allExist(directory: string, files: readonly string[], timeoutMs: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const watcher = watch(directory);
		const timer = setTimeout(() => {
			watcher.close();
			reject(new Error("log-rotation race workers did not start in time"));
		}, timeoutMs);
		const check = (): void => {
			if (!files.every((file) => existsSync(file))) return;
			clearTimeout(timer);
			watcher.close();
			resolve();
		};
		watcher.on("change", check);
		check();
	});
}

describe("senpi#2976 processes sharing one config-reload log across the rotation cap", () => {
	it("never disables a process's sink and never tears a line", async () => {
		// given several processes that log through the same agent dir and are released at the same moment
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-2976-"));
		directories.push(agentDir);
		const barrier = join(agentDir, "go");
		const runs = Array.from({ length: WORKERS }, (_, index) =>
			execFileAsync(
				process.execPath,
				[workerPath, agentDir, barrier, `w${index}`, String(LINES_PER_WORKER), String(MAX_BYTES)],
				{ timeout: 60_000 },
			),
		);

		// when they all write far past the small rotation cap
		// Wait until every worker signals readiness (senpi#2981): writing the barrier before the
		// workers have started would let them race past it instead of starting together.
		const readyFiles = Array.from({ length: WORKERS }, (_, index) => join(agentDir, `ready-w${index}`));
		await allExist(agentDir, readyFiles, 30_000);
		writeFileSync(barrier, "");
		const results = (await Promise.all(runs)).map(
			(run) => JSON.parse(run.stdout.trim().split("\n").pop() ?? "{}") as WorkerResult,
		);

		// then no process dropped a line, and every surviving line is a whole JSON record
		expect(results.map((result) => result.dropped)).toEqual(Array(WORKERS).fill(0));
		expect(results.every((result) => result.written === LINES_PER_WORKER)).toBe(true);
		const logPath = join(agentDir, "logs", "config-reload.log");
		for (const line of [...logLines(logPath), ...logLines(`${logPath}.1`)]) {
			expect(() => JSON.parse(line)).not.toThrow();
		}
	}, 90_000);
});
