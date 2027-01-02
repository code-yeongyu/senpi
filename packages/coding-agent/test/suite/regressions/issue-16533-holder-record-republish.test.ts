import { EventEmitter } from "node:events";
import fs, {
	type FSWatcher,
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	unlinkSync,
	watch,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { republishLostHolderRecords } from "../../../src/core/session-holder-republish.ts";
import { holdSessionFile, liveSessionHolders } from "../../../src/core/session-holders.ts";
import { getDefaultSessionDir } from "../../../src/core/session-manager.ts";
import { advanceSessionFence } from "../../../src/core/session-write-fence.ts";
import {
	cleanupIssue2184,
	isolateAgentDir,
	RECORDED,
	SESSION_ID,
	tempDir,
	writeSession,
} from "./issue-2184-support.ts";

// omo#16533: a live holder whose record another process removed (a second host unloading the same session took the
// whole session-holders directory with it) must publish itself again, or nothing can prove it holds the session.

beforeEach(isolateAgentDir);
afterEach(cleanupIssue2184);

function heldSession() {
	const cwd = join(tempDir(), "repo");
	return { cwd, sessionFile: writeSession(getDefaultSessionDir(cwd), cwd, { identity: RECORDED }) };
}

describe("issue 16533: a live holder re-publishes a record another process removed", () => {
	it.runIf(process.platform === "linux")("reconnects the watch after each holder directory removal", async () => {
		const { cwd, sessionFile } = heldSession();
		const watching = vi.spyOn(fs, "watch");
		syncBuiltinESMExports();
		const hold = await holdSessionFile(sessionFile, SESSION_ID, { cwd, expectExisting: true });
		try {
			const root = join(dirname(sessionFile), "session-holders");
			const [id = ""] = readdirSync(root);
			const record = join(root, id, `${process.pid}.json`);
			const content = readFileSync(record, "utf8");
			const watchesTaken = () => watching.mock.calls.filter(([path]) => path === dirname(record)).length;
			expect(watchesTaken()).toBe(1);
			for (let removal = 1; removal <= 3; removal++) {
				rmSync(dirname(record), { recursive: true });
				// The next removal counts only once the new directory is watched.
				await expect
					.poll(watchesTaken, { timeout: 3_000, message: `watch after removal ${removal}` })
					.toBe(removal + 1);
				expect(readFileSync(record, "utf8")).toBe(content);
			}
		} finally {
			hold.release();
			vi.restoreAllMocks();
			syncBuiltinESMExports();
		}
	});

	it("warns once and checks held records only until refused watches recover", async () => {
		const { cwd, sessionFile } = heldSession();
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const refused = vi.spyOn(fs, "watch").mockImplementation(() => {
			throw Object.assign(new Error("watch refused"), { code: "EMFILE" });
		});
		syncBuiltinESMExports();
		try {
			const hold = await holdSessionFile(sessionFile, SESSION_ID, { cwd, expectExisting: true });
			try {
				const root = join(dirname(sessionFile), "session-holders");
				const [id = ""] = readdirSync(root);
				const record = join(root, id, `${process.pid}.json`);
				const content = readFileSync(record, "utf8");
				unlinkSync(record);
				await vi.advanceTimersByTimeAsync(30_000);
				await expect.poll(() => existsSync(record)).toBe(true);
				expect(readFileSync(record, "utf8")).toBe(content);
				expect(stderr).toHaveBeenCalledTimes(1);
				if (process.platform === "linux") {
					expect(stderr).toHaveBeenCalledWith(
						expect.stringMatching(/^.*fs\.inotify\.max_user_instances.*max_user_watches.*\n$/),
					);
				}
				expect(vi.getTimerCount()).toBe(1);
				refused.mockRestore();
				syncBuiltinESMExports();
				await vi.advanceTimersByTimeAsync(30_000);
				await expect.poll(() => vi.getTimerCount()).toBe(0);
			} finally {
				hold.release();
			}
		} finally {
			vi.restoreAllMocks();
			syncBuiltinESMExports();
			vi.useRealTimers();
		}
	});

	it("waits for the timer when used-up watches are reported after watch() returned", async () => {
		const { cwd, sessionFile } = heldSession();
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const taken: FSWatcher[] = [];
		const watching = vi.spyOn(fs, "watch").mockImplementation(() => {
			const watcher = Object.assign(new EventEmitter(), { close() {}, ref: () => watcher, unref: () => watcher });
			taken.push(watcher);
			return watcher;
		});
		syncBuiltinESMExports();
		try {
			const hold = await holdSessionFile(sessionFile, SESSION_ID, { cwd, expectExisting: true });
			try {
				const before = vi.getTimerCount();
				for (const watcher of taken) {
					watcher.emit("error", Object.assign(new Error("too many open files"), { code: "EMFILE" }));
				}
				expect(vi.getTimerCount()).toBe(before + 1);
				const first = watching.mock.calls.length;
				// Past the short put-back delay the only timer left is still the slow one.
				await vi.advanceTimersByTimeAsync(1_000);
				expect(vi.getTimerCount()).toBe(before + 1);
				expect(watching).toHaveBeenCalledTimes(first);
				await vi.advanceTimersByTimeAsync(29_000);
				await expect.poll(() => watching.mock.calls.length).toBe(first * 2);
			} finally {
				hold.release();
			}
		} finally {
			vi.restoreAllMocks();
			syncBuiltinESMExports();
			vi.useRealTimers();
		}
	});

	it("restores this process's record after its whole holders directory is deleted", async () => {
		const { cwd, sessionFile } = heldSession();
		const hold = await holdSessionFile(sessionFile, SESSION_ID, { cwd, expectExisting: true });
		expect((await liveSessionHolders(sessionFile, SESSION_ID)).map(({ pid }) => pid)).toEqual([process.pid]);
		const holdersRoot = join(dirname(sessionFile), "session-holders");
		const [sessionDir = ""] = readdirSync(holdersRoot);
		const record = join(holdersRoot, sessionDir, `${process.pid}.json`);
		const content = readFileSync(record, "utf8");
		rmSync(holdersRoot, { recursive: true, force: true });
		expect(existsSync(record)).toBe(false);

		expect(await republishLostHolderRecords()).toBe(1);

		expect(readFileSync(record, "utf8")).toBe(content);
		expect((await liveSessionHolders(sessionFile, SESSION_ID)).map(({ pid }) => pid)).toEqual([process.pid]);
		hold.release();
	});

	it("puts a removed record back on its own, with no timer to run", async () => {
		const { cwd, sessionFile } = heldSession();
		const hold = await holdSessionFile(sessionFile, SESSION_ID, { cwd, expectExisting: true });
		const holdersRoot = join(dirname(sessionFile), "session-holders");
		const [sessionDir = ""] = readdirSync(holdersRoot);
		const holderDir = join(holdersRoot, sessionDir);
		const record = join(holderDir, `${process.pid}.json`);
		const restored = Promise.withResolvers<void>();
		const timeout = setTimeout(() => restored.reject(new Error("record was not put back within 5 s")), 5_000);
		const probe = watch(holderDir, () => {
			if (existsSync(record)) restored.resolve();
		});
		try {
			unlinkSync(record);
			await restored.promise;
		} finally {
			clearTimeout(timeout);
			probe.close();
		}

		expect((await liveSessionHolders(sessionFile, SESSION_ID)).map(({ pid }) => pid)).toEqual([process.pid]);
		hold.release();
	});

	it("never brings back a session whose directory was removed", async () => {
		const { cwd, sessionFile } = heldSession();
		const hold = await holdSessionFile(sessionFile, SESSION_ID, { cwd, expectExisting: true });
		rmSync(dirname(sessionFile), { recursive: true, force: true });

		expect(await republishLostHolderRecords()).toBe(0);
		expect(existsSync(dirname(sessionFile))).toBe(false);
		hold.release();
	});

	it("keeps a write failure for one record inside the repair and still restores the others", async () => {
		const first = heldSession();
		const second = heldSession();
		const blocked = await holdSessionFile(first.sessionFile, SESSION_ID, { cwd: first.cwd, expectExisting: true });
		const healthy = await holdSessionFile(second.sessionFile, SESSION_ID, { cwd: second.cwd, expectExisting: true });
		const blockedRoot = join(dirname(first.sessionFile), "session-holders");
		rmSync(blockedRoot, { recursive: true, force: true });
		writeFileSync(blockedRoot, "not a directory");
		rmSync(join(dirname(second.sessionFile), "session-holders"), { recursive: true, force: true });

		await expect(republishLostHolderRecords()).resolves.toBe(1);

		expect((await liveSessionHolders(second.sessionFile, SESSION_ID)).map(({ pid }) => pid)).toEqual([process.pid]);
		rmSync(blockedRoot, { force: true });
		blocked.release();
		healthy.release();
	});

	it("never puts back a record a takeover revoked by advancing the session's write fence", async () => {
		const { cwd, sessionFile } = heldSession();
		const hold = await holdSessionFile(sessionFile, SESSION_ID, { cwd, expectExisting: true });
		const holdersRoot = join(dirname(sessionFile), "session-holders");
		const [sessionDir = ""] = readdirSync(holdersRoot);
		const record = join(holdersRoot, sessionDir, `${process.pid}.json`);
		await advanceSessionFence(sessionFile);
		unlinkSync(record);

		expect(await republishLostHolderRecords()).toBe(0);

		expect(existsSync(record)).toBe(false);
		expect(await liveSessionHolders(sessionFile, SESSION_ID)).toEqual([]);
		hold.release();
	});

	it("never re-publishes a record after its hold is released", async () => {
		const { cwd, sessionFile } = heldSession();
		const hold = await holdSessionFile(sessionFile, SESSION_ID, { cwd, expectExisting: true });
		hold.release();

		expect(await republishLostHolderRecords()).toBe(0);
		expect(await liveSessionHolders(sessionFile, SESSION_ID)).toEqual([]);
		expect(existsSync(sessionFile)).toBe(true);
	});
});
