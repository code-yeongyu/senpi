import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { releaseLock, takeLock } from "../../../src/core/lock-owner.ts";

// senpi#9457: the sweep runs once the lock is published. An error it threw kept the lock's record from the caller, so
// the lock was never released and the session stayed "busy" until the process ended.
describe("senpi#9457 the sweep of lock leftovers never decides about a lock that was taken", () => {
	let dir: string;
	let lock: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "senpi-9457-"));
		lock = join(dir, "session.jsonl.lock");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	async function takeTwice(): Promise<void> {
		for (let turn = 0; turn < 2; turn++) {
			const record = await takeLock(lock);
			expect(existsSync(lock)).toBe(true);
			await releaseLock(lock, record);
			expect(existsSync(lock)).toBe(false);
		}
	}

	it("leaves the directory that a live process is reclaiming", async () => {
		const reclaiming = `${lock}.${process.pid}.abcd1234.reclaim`;
		mkdirSync(reclaiming);
		// It was the lock of a process from before this boot, and moving it aside kept its time.
		utimesSync(reclaiming, 1, 1);
		await takeTwice();
		expect(existsSync(reclaiming)).toBe(true);
	});

	it("removes the directory of a process that was killed while reclaiming", async () => {
		const left = `${lock}.99999999.abcd1234.reclaim`;
		mkdirSync(left);
		await takeTwice();
		expect(existsSync(left)).toBe(false);
	});

	it("hands out the lock when a leftover cannot be swept, and sweeps the others", async () => {
		// Not empty, so rmdir refuses it on every platform and for every user.
		const stuck = `${lock}.99999999.abcd1234.reclaim`;
		mkdirSync(stuck);
		writeFileSync(join(stuck, "kept"), "");
		const others = ["11111111", "ffffffff"].map((hex) => `${lock}.99999999.${hex}.tmp`);
		for (const other of others) writeFileSync(other, "");
		await takeTwice();
		expect(existsSync(join(stuck, "kept"))).toBe(true);
		expect(others.filter((other) => existsSync(other))).toEqual([]);
	});
});
