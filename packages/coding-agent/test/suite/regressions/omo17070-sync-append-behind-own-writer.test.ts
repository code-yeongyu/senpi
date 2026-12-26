import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, realpathSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import { withTranscriptLock } from "../../../src/core/session-file-lock.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";

// oh-my-openagent#17070: a synchronous append (omo's memory nudge appends from an input_disposition handler) failed
// the turn with "Session file is busy" while this process's own asynchronous writer held the transcript lock - the
// first header write counts as flushed before it releases the lock. The append is now written right after that writer;
// a lock held by anyone else (another manager, a bare holder, another process) still refuses it.
const sessionFileLock = new URL("../../../src/core/session-file-lock.ts", import.meta.url).pathname;
const children: ChildProcess[] = [];

afterEach(async () => {
	for (const child of children.splice(0)) {
		if (child.exitCode !== null || child.signalCode !== null) continue;
		const exited = once(child, "exit");
		child.kill("SIGKILL");
		await exited;
	}
});

function flushedSession() {
	const dir = makeTempDir(join(tmpdir(), "omo17070-"));
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const file = manager.getSessionFile();
	if (!file || !manager.isTranscriptFlushed()) throw new Error("expected a flushed session file");
	return { manager, file: realpathSync(file) };
}

const fileIds = (file: string) =>
	readFileSync(file, "utf8")
		.trimEnd()
		.split("\n")
		.map((line) => (JSON.parse(line) as { id: string }).id);

const memoryIds = async (manager: SessionManager) => [
	manager.getHeader()?.id,
	...(await manager.getEntries()).map((e) => e.id),
];

describe("oh-my-openagent#17070: a synchronous append behind this process's own transcript writer", () => {
	it("is written after that writer releases the lock, in commit order, before the transcript counts as committed", async () => {
		const { manager, file } = flushedSession();
		await withTranscriptLock(
			file,
			async () => {
				manager.appendCustomEntry("memory-nudge", { n: 1 });
				manager.appendCustomEntry("memory-nudge", { n: 2 });
				expect(fileIds(file)).toHaveLength(2);
			},
			{ owner: manager },
		);
		// The lock is free, but the deferred lines are not written yet: this one must queue behind them.
		manager.appendCustomEntry("memory-nudge", { n: 3 });
		await manager.transcriptCommitted();
		expect(fileIds(file)).toEqual(await memoryIds(manager));
		expect(fileIds(file)).toHaveLength(5);
		manager.dispose();
	});

	it("rejects transcriptCommitted when the deferred write fails, and the next append writes the backlog first", async () => {
		const { manager, file } = flushedSession();
		await withTranscriptLock(
			file,
			async () => {
				manager.appendCustomEntry("memory-nudge", { n: 1 });
				renameSync(file, `${file}.away`);
			},
			{ owner: manager },
		);
		const failure = await manager.transcriptCommitted().then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(Error);
		expect(String(failure)).toMatch(/transcript_not_committed/);
		expect((failure as Error).cause).toMatchObject({ code: "ENOENT" });

		renameSync(`${file}.away`, file);
		manager.appendCustomEntry("memory-nudge", { n: 2 });
		await manager.transcriptCommitted();
		expect(fileIds(file)).toEqual(await memoryIds(manager));
		manager.dispose();
	});

	it("still refuses when a writer of anyone else in this process holds the lock", async () => {
		const { manager, file } = flushedSession();
		const peer = SessionManager.open(file);
		await withTranscriptLock(file, async () => {
			expect(() => manager.appendCustomEntry("memory-nudge", { n: 1 })).toThrow(
				expect.objectContaining({ code: "ELOCKED", message: "Session file is busy" }),
			);
		});
		await withTranscriptLock(
			file,
			async () => {
				expect(() => manager.appendCustomEntry("memory-nudge", { n: 2 })).toThrow(
					expect.objectContaining({ code: "ELOCKED", message: "Session file is busy" }),
				);
			},
			{ owner: peer },
		);
		await manager.transcriptCommitted();
		expect(fileIds(file)).toEqual(await memoryIds(manager));
		peer.dispose();
		manager.dispose();
	});

	it("still refuses when another process holds the lock", async () => {
		const { manager, file } = flushedSession();
		const script = `
			const { withTranscriptLock } = await import(${JSON.stringify(sessionFileLock)});
			process.stdin.resume();
			await withTranscriptLock(${JSON.stringify(file)}, async () => {
				process.stdout.write("held\\n");
				await new Promise(() => {});
			});
		`;
		const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
			stdio: ["pipe", "pipe", "inherit"],
		});
		children.push(child);
		const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
		expect((await lines.next()).value).toBe("held");

		expect(() => manager.appendCustomEntry("memory-nudge", { n: 1 })).toThrow(
			expect.objectContaining({ code: "ELOCKED", message: "Session file is busy" }),
		);
		await manager.transcriptCommitted();
		expect(fileIds(file)).toEqual(await memoryIds(manager));
		manager.dispose();
	});
});
