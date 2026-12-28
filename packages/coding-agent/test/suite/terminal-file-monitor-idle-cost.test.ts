import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const opened = vi.hoisted(() => ({ files: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		open: (...args: Parameters<typeof actual.open>) => {
			opened.files += 1;
			return actual.open(...args);
		},
	};
});

import { open, realpath } from "node:fs/promises";
import { checkFileOnce } from "../../src/core/extensions/builtin/terminal/file-monitor-check.ts";
import type { FileMonitorRecord } from "../../src/core/extensions/builtin/terminal/file-monitor-record.ts";
import { digestFileHandle } from "../../src/core/extensions/builtin/terminal/monitor-file-digest.ts";
import { FILE_MONITOR_POLL_MS, FileWatchLoop } from "../../src/core/extensions/builtin/terminal/monitor-file-watch.ts";

const TWO_SECONDS = 2_000 / FILE_MONITOR_POLL_MS;
const THIRTY_SECONDS = 30_000 / FILE_MONITOR_POLL_MS;

describe("a file watch with nothing to report", () => {
	let dir: string;
	let path: string;
	let fired: string[];
	let settled: string[];

	beforeEach(async () => {
		dir = await realpath(mkdtempSync(join(tmpdir(), "monitor-idle-")));
		path = join(dir, "watched.log");
		[fired, settled] = [[], []];
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	/** The fields a check reads, as registration leaves them. */
	async function watching(event: "create" | "modify"): Promise<FileMonitorRecord> {
		const base = { path, canonicalPath: path, canonicalParent: dir, event, paused: false, settled: false };
		const loop = { pendingChange: false, sameStatChecks: 0, checksSinceProof: 0 };
		if (event === "create")
			return {
				...base,
				...loop,
				present: false,
				mtimeMs: 0,
				size: 0,
				ctimeMs: 0,
				device: 0,
				inode: 0,
				digest: "",
			} as FileMonitorRecord;
		writeFileSync(path, "before\n");
		return { ...base, ...loop, present: true, ...(await seen()) } as FileMonitorRecord;
	}

	async function seen() {
		const handle = await open(path, "r");
		const { mtimeMs, size, ctimeMs, dev: device, ino: inode } = await handle.stat();
		const digest = await digestFileHandle(handle);
		await handle.close();
		return { mtimeMs, size, ctimeMs, device, inode, digest };
	}

	/** Polls until the watch reports, at most `times`; returns how many polls that took. */
	async function poll(record: FileMonitorRecord, times: number): Promise<number> {
		for (let n = 1; n <= times; n++) {
			await checkFileOnce(record, { fire: (line) => fired.push(line), settle: (why) => settled.push(why) });
			if (fired.length + settled.length > 0) return n;
		}
		return times;
	}

	it("opens the file for 2 s, then only looks at its stat, and proves it again within 30 s", async () => {
		const record = await watching("modify");
		opened.files = 0;
		await poll(record, TWO_SECONDS);
		expect(opened.files).toBe(TWO_SECONDS);
		await poll(record, THIRTY_SECONDS - 1);
		expect(opened.files).toBe(TWO_SECONDS);
		await poll(record, 1);
		expect(opened.files).toBe(TWO_SECONDS + 1);
		expect([fired, settled]).toEqual([[], []]);
	});

	it("reports a rewrite that keeps size and mtime on the next poll", async () => {
		const record = await watching("modify");
		await poll(record, TWO_SECONDS + 5);
		const { atime, mtime } = statSync(path);
		writeFileSync(path, "BEFORE\n");
		utimesSync(path, atime, mtime);
		expect(await poll(record, 1)).toBe(1);
		expect(fired).toEqual([`modify ${path}`]);
	});

	it.each([
		["right after the last look", 0, 1],
		["on a watch at rest", TWO_SECONDS, THIRTY_SECONDS],
	])("reports a rewrite that its stat does not show, %s", async (_when, polledBefore, within) => {
		const record = await watching("modify");
		await poll(record, polledBefore);
		writeFileSync(path, "BEFORE\n");
		// What a write in the same tick of the file clock leaves: other content under the stat already known.
		const { digest: _new, ...stat } = await seen();
		Object.assign(record, stat);
		expect(await poll(record, within)).toBe(within);
		expect(fired).toEqual([`modify ${path}`]);
	});

	it("reports a file that appears on the next poll", async () => {
		const record = await watching("create");
		await poll(record, TWO_SECONDS + 5);
		writeFileSync(path, "");
		expect(await poll(record, 1)).toBe(1);
		expect(fired).toEqual([`create ${path}`]);
	});

	it("wakes the process once for all watches, and not at all once none is left", () => {
		vi.useFakeTimers();
		try {
			const checks = [0, 0, 0];
			const loops = checks.map((_, index) => new FileWatchLoop(() => void checks[index]++));
			expect(vi.getTimerCount()).toBe(1);
			loops[1]?.pause();
			vi.advanceTimersByTime(FILE_MONITOR_POLL_MS * 2);
			expect(checks).toEqual([2, 0, 2]);
			for (const loop of loops) loop.stop();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
});
