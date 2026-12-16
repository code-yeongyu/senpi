import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { lockTranscript, withTranscriptLock } from "../../../src/core/session-file-lock.ts";
import { ownTranscriptLockHolder, readProcessStartMsSync } from "../../../src/core/transcript-lock-owner.ts";

// senpi#8824: a transcript lock left by a killed process refused that session forever. The lock now names its owner
// (pid, boot, process start), and a contender reclaims it only when that owner is provably gone.

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

function transcript(): string {
	const dir = mkdtempSync(join(tmpdir(), "senpi-8824-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "main.jsonl");
	writeFileSync(file, "");
	return file;
}

/** What a process killed between lock and unlock leaves: the lock directory and its owner record. */
function orphanLock(file: string, holder: object | undefined): string {
	const lock = `${file}.lock`;
	mkdirSync(lock, { mode: 0o700 });
	if (holder !== undefined) writeFileSync(`${lock}.holder`, JSON.stringify(holder));
	return lock;
}

async function exitedPid(): Promise<number> {
	const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
	const pid = child.pid;
	if (pid === undefined) throw new Error("child has no pid");
	await new Promise<void>((resolve) => child.once("exit", () => resolve()));
	return pid;
}

async function stoppedChild(): Promise<ChildProcess & { pid: number }> {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	if (child.pid === undefined) throw new Error("child has no pid");
	await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
	child.kill("SIGSTOP");
	cleanups.push(() => child.kill("SIGKILL"));
	return child as ChildProcess & { pid: number };
}

it("#given a lock whose owner was killed #when the transcript is locked again #then the lock is reclaimed on both paths", async () => {
	// given
	const file = transcript();
	const own = ownTranscriptLockHolder();
	orphanLock(file, { ...own, pid: await exitedPid() });

	// when
	const release = lockTranscript(file);
	release();
	orphanLock(file, { ...own, pid: await exitedPid() });
	const ran = await withTranscriptLock(file, async () => "ran");

	// then
	expect(ran).toBe("ran");
});

it.skipIf(process.platform === "win32")(
	"#given a lock held by a live but stopped process #when the transcript is locked #then the lock is respected",
	async () => {
		// given
		const file = transcript();
		const child = await stoppedChild();
		const started = readProcessStartMsSync(child.pid) ?? Date.now();
		orphanLock(file, { ...ownTranscriptLockHolder(), pid: child.pid, processStartedAtMs: started });

		// when / then
		expect(() => lockTranscript(file)).toThrow(expect.objectContaining({ code: "ELOCKED" }));
		await expect(withTranscriptLock(file, async () => {})).rejects.toMatchObject({ code: "ELOCKED" });
	},
);

it("#given an owner-less lock from before this boot #when the transcript is locked #then the lock is reclaimed", async () => {
	// given
	const file = transcript();
	const lock = orphanLock(file, undefined);
	const beforeBoot = new Date(Date.now() - uptime() * 1000 - 3_600_000);
	utimesSync(lock, beforeBoot, beforeBoot);

	// when
	const ran = await withTranscriptLock(file, async () => "ran");

	// then
	expect(ran).toBe("ran");
});

it("#given an owner-less lock from this boot #when the transcript is locked #then it is still refused", async () => {
	// given
	const file = transcript();
	orphanLock(file, undefined);

	// when / then
	expect(() => lockTranscript(file)).toThrow(expect.objectContaining({ code: "ELOCKED" }));
	await expect(withTranscriptLock(file, async () => {})).rejects.toMatchObject({ code: "ELOCKED" });
});
