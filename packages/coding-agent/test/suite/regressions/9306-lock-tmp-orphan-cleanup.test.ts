import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { releaseLock, releaseLockSync, takeLock, takeLockSync } from "../../../src/core/lock-owner.ts";
import { backupTornBytes } from "../../../src/core/session-write-recovery.ts";

// senpi#9306: lock-owner publish/reclaim must leave 0 orphan `.jsonl.lock.*.tmp` / `.reclaim`
// files on crash or failed create, and must sweep stale dead-PID lock temps when taking the lock.
describe("senpi#9306 lock temporary files and orphan cleanup", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("sweeps stale dead-PID .jsonl.lock.*.tmp and .reclaim files when acquiring the lock (async and sync)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-9306-lock-sweep-"));
		dirs.push(dir);
		const transcript = join(dir, "session.jsonl");
		const lock = `${transcript}.lock`;
		writeFileSync(transcript, '{"type":"session","id":"s1"}\n');

		// Simulate crashed processes (dead PID 99999999) leaving .jsonl.lock.<pid>.<hex>.tmp and .reclaim files
		const deadRecord = JSON.stringify({ token: "deadtok", pid: 99_999_999, processStartedAtMs: 1 });
		const deadTmp1 = `${lock}.99999999.a1b2c3d4.tmp`;
		const deadTmp2 = `${lock}.99999999.deadbeef.tmp`;
		const deadReclaim = `${lock}.99999999.cafebabe.reclaim`;
		writeFileSync(deadTmp1, deadRecord);
		writeFileSync(deadTmp2, ""); // empty file left by crash mid-create
		writeFileSync(deadReclaim, deadRecord);

		// A live process's in-flight .tmp file must NOT be deleted
		const liveRecord = JSON.stringify({
			token: "livetok",
			pid: process.pid,
			processStartedAtMs: Date.now(),
		});
		const liveTmp = `${lock}.${process.pid}.11223344.tmp`;
		writeFileSync(liveTmp, liveRecord);

		const rec = await takeLock(lock);
		await releaseLock(lock, rec);

		expect(existsSync(deadTmp1)).toBe(false);
		expect(existsSync(deadTmp2)).toBe(false);
		expect(existsSync(deadReclaim)).toBe(false);
		expect(existsSync(liveTmp)).toBe(true);

		// Sync path must also sweep dead-PID lock temps
		const deadTmpSync = `${lock}.99999998.feedface.tmp`;
		writeFileSync(deadTmpSync, deadRecord);
		const recSync = takeLockSync(lock);
		releaseLockSync(lock, recSync);
		expect(existsSync(deadTmpSync)).toBe(false);

		rmSync(liveTmp, { force: true });
		const leftoverTemps = readdirSync(dir).filter(
			(f) => f.includes(".lock.") && (f.endsWith(".tmp") || f.endsWith(".reclaim")),
		);
		expect(leftoverTemps).toEqual([]);
	});

	it("leaves 0 .tmp and 0 .torn files when backupTornBytes fails on a read-only/unwritable path", () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-9306-torn-fail-"));
		dirs.push(dir);
		const missingParent = join(dir, "nonexistent", "session.jsonl");
		expect(() => backupTornBytes(missingParent, Buffer.from("partial"), "write_failed")).toThrow();
		const entries = readdirSync(dir);
		expect(entries.filter((f) => f.endsWith(".tmp") || f.includes(".torn-"))).toEqual([]);
	});
});
