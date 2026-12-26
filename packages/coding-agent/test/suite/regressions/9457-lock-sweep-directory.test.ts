import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { releaseLock, takeLock } from "../../../src/core/lock-owner.ts";
import { withTranscriptLock } from "../../../src/core/session-file-lock.ts";

// senpi#9457: a contender moves an older build's directory lock aside as `<lock>.<pid>.<hex>.reclaim`, a directory. The
// orphan sweep read it as a file, failed with EISDIR after the lock was published, and left that lock behind.
describe("senpi#9457 the orphan sweep meets a directory", () => {
	const DEAD_PID = 99_999_999;
	let dir: string;
	let transcript: string;
	let lock: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "senpi-9457-"));
		transcript = join(dir, "session.jsonl");
		lock = `${transcript}.lock`;
		writeFileSync(transcript, '{"type":"session","id":"s1"}\n');
	});

	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("takes the lock beside a directory a live contender is reclaiming, and leaves that directory to it", async () => {
		const reclaiming = `${lock}.${process.ppid}.abcd1234.reclaim`;
		mkdirSync(reclaiming);

		await expect(withTranscriptLock(transcript, async () => "written")).resolves.toBe("written");
		await expect(withTranscriptLock(transcript, async () => "again")).resolves.toBe("again");

		expect(existsSync(reclaiming)).toBe(true);
		expect(existsSync(lock)).toBe(false);
	});

	it("removes a directory whose contender is gone", async () => {
		const orphan = `${lock}.${DEAD_PID}.abcd1234.reclaim`;
		mkdirSync(orphan);

		await releaseLock(lock, await takeLock(lock));

		expect(existsSync(orphan)).toBe(false);
	});

	it("releases the lock it just took when the sweep itself fails", async () => {
		// A link to itself fails every lookup with ELOOP, also for root, which file modes would not stop.
		const unreadable = `${lock}.${DEAD_PID}.abcd1234.tmp`;
		symlinkSync(unreadable, unreadable);

		await expect(takeLock(lock)).rejects.toMatchObject({ code: "ELOOP" });
		expect(existsSync(lock)).toBe(false);
	});
});
