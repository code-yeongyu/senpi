import { spawn, type ChildProcess } from "node:child_process";
import {
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { rotateLogIfNeeded, settledLogRotations } from "../../../src/core/log-file-rotation.ts";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const workerPath = new URL("../../fixtures/issue-9288-log-rotation-worker.ts", import.meta.url).pathname;
const children: ChildProcess[] = [];
const directories: string[] = [];

function worker(logPath: string): Promise<void> {
	const child = spawn(process.execPath, [workerPath, logPath], { stdio: "ignore" });
	children.push(child);
	const result = new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) =>
			code === 0
				? resolve()
				: reject(new Error("rotation worker exited with " + (code ?? "null") + "/" + (signal ?? "null"))),
		);
	});
	result.catch(() => undefined);
	return result;
}

afterEach(() => {
	for (const child of children.splice(0))
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("senpi#9288 log rotation lock ownership", () => {
	it("keeps a fresh lock and .1 safe after stale-lock cleanup on a real filesystem", async () => {
		const directory = mkdtempSync(join(tmpdir(), "senpi-9288-"));
		directories.push(directory);
		const logPath = join(directory, "app.log");
		const lockPath = logPath + ".rotate-lock";
		const staleOwner = "999999:stale-" + randomUUID();
		const freshOwner = process.pid + ":fresh-" + randomUUID();
		writeFileSync(logPath, "x".repeat(100));
		writeFileSync(logPath + ".1", "sentinel");
		writeFileSync(lockPath, staleOwner, { mode: 0o600 });
		const stale = new Date(Date.now() - 20_000);
		utimesSync(lockPath, stale, stale);

		await worker(logPath);
		writeFileSync(lockPath, freshOwner, { mode: 0o600 });
		await worker(logPath);

		expect(readFileSync(logPath + ".1", "utf8")).toBe("sentinel");
		expect(readFileSync(lockPath, "utf8")).toBe(freshOwner);
		expect(statSync(logPath).size).toBe(100);
		expect(readdirSync(directory).some((name) => name.includes(".stale-"))).toBe(false);
	});

	it("preserves a fresh lock inserted in the beforeQuarantine window and leaves .1 untouched", async () => {
		const directory = mkdtempSync(join(tmpdir(), "senpi-9288-race-"));
		directories.push(directory);
		const logPath = join(directory, "app.log");
		const lockPath = logPath + ".rotate-lock";
		const staleOwner = "999999:stale-" + randomUUID();
		const freshOwner = process.pid + ":fresh-" + randomUUID();
		writeFileSync(logPath, "x".repeat(100));
		writeFileSync(logPath + ".1", "sentinel");
		writeFileSync(lockPath, staleOwner, { mode: 0o600 });
		const stale = new Date(Date.now() - 20_000);
		utimesSync(lockPath, stale, stale);

		let hookFired = false;
		rotateLogIfNeeded(logPath, 50, 80, {
			beforeQuarantine: (targetLockPath) => {
				if (targetLockPath !== lockPath) return;
				hookFired = true;
				const replacement = targetLockPath + ".replacement-" + randomUUID();
				writeFileSync(replacement, freshOwner, { mode: 0o600 });
				renameSync(replacement, targetLockPath);
			},
		});
		await settledLogRotations();

		expect(hookFired).toBe(true);
		expect(readFileSync(lockPath, "utf8")).toBe(freshOwner);
		expect(readFileSync(logPath + ".1", "utf8")).toBe("sentinel");
		expect(statSync(logPath).size).toBe(100);
		expect(readdirSync(directory).some((name) => name.includes(".stale-"))).toBe(false);
	});
});
