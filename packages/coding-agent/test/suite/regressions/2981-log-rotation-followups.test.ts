import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpLogger } from "../../../src/core/extensions/builtin/mcp/log.ts";
import { rotateLogIfNeeded, settledLogRotations } from "../../../src/core/log-file-rotation.ts";

const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const directory = mkdtempSync(join(tmpdir(), prefix));
	directories.push(directory);
	return directory;
}

/** Spawns a child that exits at once and returns its (now dead) pid. */
function deadPid(): Promise<number> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--version"], { stdio: "ignore" });
		child.once("error", reject);
		child.once("exit", () => resolve(child.pid ?? -1));
	});
}

function backdate(path: string, ageMs: number): void {
	const stale = new Date(Date.now() - ageMs);
	utimesSync(path, stale, stale);
}

/** A log over a 10-byte cap with a lock file whose owner and age the case chooses. */
function lockedLog(owner: string | undefined, ageMs: number) {
	const directory = tempDir("senpi-2981-");
	const logPath = join(directory, "app.log");
	writeFileSync(logPath, "x".repeat(100));
	const lockPath = `${logPath}.rotate-lock`;
	writeFileSync(lockPath, owner ?? "");
	backdate(lockPath, ageMs);
	return { logPath, lockPath };
}

describe("senpi#2981 log rotation follow-ups", () => {
	it("never clears a stale lock whose owner process is still alive", async () => {
		const { logPath, lockPath } = lockedLog(`${process.pid}:${randomUUID()}`, 20_000);

		rotateLogIfNeeded(logPath, 1, 10);
		await settledLogRotations();

		expect(existsSync(lockPath)).toBe(true);
		expect(existsSync(`${logPath}.1`)).toBe(false);
	});

	it("clears a stale lock whose owner is gone, and the next rotation runs", async () => {
		const { logPath, lockPath } = lockedLog(`${await deadPid()}:${randomUUID()}`, 20_000);

		rotateLogIfNeeded(logPath, 1, 10);
		await settledLogRotations();
		expect(existsSync(lockPath)).toBe(false);

		rotateLogIfNeeded(logPath, 1, 10);
		await settledLogRotations();
		expect(readFileSync(`${logPath}.1`, "utf8")).toHaveLength(100);
		expect(existsSync(lockPath)).toBe(false);
	});

	it("leaves a fresh lock alone and never removes a lock it does not own", async () => {
		const owner = `${process.pid}:${randomUUID()}`;
		const { logPath, lockPath } = lockedLog(owner, 0);

		rotateLogIfNeeded(logPath, 1, 10);
		await settledLogRotations();

		expect(readFileSync(lockPath, "utf8")).toBe(owner);
		expect(existsSync(`${logPath}.1`)).toBe(false);
	});

	it("keeps appends synchronous: an append past the cap is written before the rotation runs", async () => {
		const directory = tempDir("senpi-2981-");
		const logPath = join(directory, "app.log");
		writeFileSync(logPath, "x".repeat(100));

		rotateLogIfNeeded(logPath, 5, 10);
		writeFileSync(logPath, "line\n", { flag: "a" });
		await settledLogRotations();

		const kept = [
			existsSync(logPath) ? readFileSync(logPath, "utf8") : "",
			readFileSync(`${logPath}.1`, "utf8"),
		].join("");
		expect(kept).toContain("line\n");
	});

	it("notes a paused MCP file sink once per outage, not once per retry window", async () => {
		vi.useFakeTimers();
		try {
			const directory = tempDir("senpi-2981-");
			const logDir = join(directory, "logs");
			mkdirSync(logDir, { recursive: true });
			const logger = createMcpLogger("alpha", { logDir });
			// block the file path with a directory so every write fails
			const blockedPath = join(logDir, "alpha.log");
			const sinkNotes = (): string[] => logger.getRingBuffer().filter((line) => line.includes("file sink"));

			mkdirSync(blockedPath);
			logger.error("boom 1");
			expect(sinkNotes()).toHaveLength(1);
			expect(sinkNotes()[0]).toContain("retrying");

			// a second failed attempt after the retry window is the same outage: still one note
			await vi.advanceTimersByTimeAsync(6_000);
			logger.error("boom 2");
			expect(sinkNotes()).toHaveLength(1);

			// a successful write ends the outage; the next failure is a new outage
			rmSync(blockedPath, { recursive: true, force: true });
			await vi.advanceTimersByTimeAsync(6_000);
			logger.error("recovered");
			expect(sinkNotes()).toHaveLength(1);
			rmSync(blockedPath, { force: true });
			mkdirSync(blockedPath);
			await vi.advanceTimersByTimeAsync(6_000);
			logger.error("boom 3");
			expect(sinkNotes()).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});
});
