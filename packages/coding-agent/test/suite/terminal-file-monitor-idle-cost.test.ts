import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const opened = vi.hoisted(() => ({ files: 0 }));
const reported = vi.hoisted((): Array<(kind: string, name: string) => void> => []);
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const watch = (dir: string, listener: (kind: string, name: string | null) => void) => {
		reported.push(listener);
		return actual.watch(dir, listener);
	};
	return { ...actual, watch };
});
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
import { FileMonitorSource } from "../../src/core/extensions/builtin/terminal/file-monitor-source.ts";
import { digestFileHandle } from "../../src/core/extensions/builtin/terminal/monitor-file-digest.ts";
import { FILE_MONITOR_POLL_MS } from "../../src/core/extensions/builtin/terminal/monitor-file-watch.ts";
import type { MonitorSourceHost } from "../../src/core/extensions/builtin/terminal/monitor-types.ts";
import { pinMtime, untilFilesystemClockPasses } from "../extensions/source-clock.ts";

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
		pinMtime(path);
		Object.assign(record, await seen());
		await poll(record, TWO_SECONDS + 5);
		untilFilesystemClockPasses(dir, statSync(path, { bigint: true }).ctimeNs);
		writeFileSync(path, "BEFORE\n");
		pinMtime(path);
		expect((await seen()).mtimeMs).toBe(record.mtimeMs);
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

	it("comes to rest again on a file that was replaced by an equal one", async () => {
		const record = await watching("modify");
		pinMtime(path);
		Object.assign(record, await seen());
		await poll(record, TWO_SECONDS);
		writeFileSync(join(dir, "next"), "before\n");
		pinMtime(join(dir, "next"));
		renameSync(join(dir, "next"), path);
		await poll(record, TWO_SECONDS + 1);
		opened.files = 0;
		await poll(record, 5);
		expect([opened.files, fired, settled]).toEqual([0, [], []]);
	});

	it.skipIf(process.platform === "win32")("notices on the next poll that a parent link points elsewhere", async () => {
		const [here, there, current] = ["1", "2", "current"].map((name) => join(dir, name)) as [string, string, string];
		for (const release of [here, there]) mkdirSync(release);
		writeFileSync(join(there, "watched.log"), "before\n");
		symlinkSync(here, current);
		path = join(current, "watched.log");
		const record = { ...(await watching("modify")), canonicalPath: join(here, "watched.log"), canonicalParent: here };
		await poll(record, TWO_SECONDS + 5);
		rmSync(current);
		symlinkSync(there, current);
		expect(await poll(record, 1)).toBe(1);
		expect(settled).toEqual([`watcher error: monitored parent changed: ${current}`]);
	});

	it("proves a watch at rest at once when the file system reports the file", async () => {
		writeFileSync(path, "before\n");
		const source = new FileMonitorSource(
			{ emit: () => {}, emitRaw: () => {}, changed: () => {}, ended: () => {} } as unknown as MonitorSourceHost,
			undefined,
		);
		const options = { description: "probe", path, event: "modify", timeoutMs: 10_000, cwd: dir } as const;
		const { id } = await source.registerFile(options);
		const record = source.get(id);
		if (!record) throw new Error("not registered");
		record.watch.pause(); // only the reported event may start a check
		record.sameStatChecks = TWO_SECONDS;
		opened.files = 0;
		reported.at(-1)?.("change", "watched.log");
		await record.checking;
		expect(opened.files).toBe(1);
		source.dispose();
	});
});
