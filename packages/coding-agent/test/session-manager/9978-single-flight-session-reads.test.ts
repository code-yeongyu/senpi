import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTempDir } from "../../../../scripts/vitest-temp.ts";
import type { HistoryReducer } from "../../src/core/session-history-reduce.ts";
import {
	loadEntriesFromFileAsync,
	SessionManager,
	setSessionEntryLoaderForTesting,
} from "../../src/core/session-manager.ts";
import {
	clearSessionSummaryCache,
	readCachedSessionSummary,
	sessionSummaryStreamCount,
} from "../../src/core/session-summary-cache.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

function idCountReducer(): HistoryReducer<number> {
	return {
		initial: () => 0,
		add: (count) => count + 1,
	};
}

function idsReducer(): HistoryReducer<string[]> {
	return {
		initial: () => [],
		add: (ids, entry) => {
			ids.push(entry.id);
			return ids;
		},
	};
}

async function createCompactedSession(dir: string): Promise<{ session: SessionManager; file: string; baseCount: number }> {
	const writer = SessionManager.create(dir, dir);
	let firstKept = "";
	for (let i = 0; i < 6; i++) {
		const id = writer.appendMessage(userMsg(`prompt ${i} ${"x".repeat(256)}`));
		writer.appendMessage(assistantMsg(`reply ${i} ${"y".repeat(256)}`));
		if (i === 4) firstKept = id;
	}
	writer.appendCompaction("summary", firstKept, 500);
	writer.appendMessage(userMsg("after compaction"));
	writer.appendMessage(assistantMsg("post-compaction reply"));
	const file = writer.getSessionFile()!;
	const baseCount = writer.getEntryCount();
	writer.dispose();

	const session = await SessionManager.openAsync(file, dir);
	expect(session.holdsMaterializedHistory()).toBe(false);
	return { session, file, baseCount };
}

describe("senpi#9978 single-flight session file reads", () => {
	let dir: string;
	let restoreLoader: (() => void) | undefined;
	let session: SessionManager | undefined;

	beforeEach(() => {
		dir = makeTempDir(join(tmpdir(), "s9978-reads-"));
		clearSessionSummaryCache();
	});

	afterEach(() => {
		restoreLoader?.();
		restoreLoader = undefined;
		session?.dispose();
		session = undefined;
		clearSessionSummaryCache();
	});

	it("never overlaps whole-file reads when concurrent callers arrive while the session file grows", async () => {
		const opened = await createCompactedSession(dir);
		session = opened.session;

		let active = 0;
		let peakConcurrent = 0;
		let totalLoads = 0;
		let releaseFirstRead: (() => void) | undefined;
		let firstReadStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			firstReadStarted = resolve;
		});

		restoreLoader = setSessionEntryLoaderForTesting(async (...args) => {
			totalLoads++;
			active++;
			if (active > peakConcurrent) peakConcurrent = active;
			try {
				if (totalLoads === 1) {
					firstReadStarted();
					await new Promise<void>((resolve) => {
						releaseFirstRead = resolve;
					});
				}
				return await loadEntriesFromFileAsync(...args);
			} finally {
				active--;
			}
		});

		const reducerA = idCountReducer();
		const reducerB = idsReducer();

		// Start a mix of overlapping full-history readers: getEntries, entries(), and cold reducers (same + distinct).
		const pEntries1 = session.getEntries();
		await started;

		const pEntries2 = session.getEntries();
		const pIter = (async () => {
			const ids: string[] = [];
			for await (const entry of session!.entries()) ids.push(entry.id);
			return ids;
		})();
		const pReduceA1 = session.reduceHistory(reducerA);
		const pReduceA2 = session.reduceHistory(reducerA);
		const pReduceB = session.reduceHistory(reducerB);

		// Grow the session file while the single-flight whole-file read is paused in flight, then launch more callers.
		const appended1 = session.appendCustomEntry("mid-read-growth", { n: 1 });
		const appended2 = session.appendCustomEntry("mid-read-growth", { n: 2 });
		const pEntriesAfterGrowth = session.getEntries();
		const pReduceAfterGrowth = session.reduceHistory(reducerA);

		releaseFirstRead?.();

		const [entries1, entries2, entriesAfterGrowth, iterIds, countA1, countA2, countAfterGrowth, idsB] =
			await Promise.all([
				pEntries1,
				pEntries2,
				pEntriesAfterGrowth,
				pIter,
				pReduceA1,
				pReduceA2,
				pReduceAfterGrowth,
				pReduceB,
			]);

		// At most one whole-file read may run at a time, and all overlapping callers share it.
		expect(peakConcurrent).toBe(1);
		expect(totalLoads).toBe(1);

		const expectedTotal = opened.baseCount + 2;
		// Callers started before the append see their snapshot length; callers started after see the appended tail too.
		expect(entries1).toHaveLength(opened.baseCount);
		expect(entries2).toHaveLength(opened.baseCount);
		expect(entriesAfterGrowth).toHaveLength(expectedTotal);
		expect(entriesAfterGrowth.at(-2)?.id).toBe(appended1);
		expect(entriesAfterGrowth.at(-1)?.id).toBe(appended2);
		expect(iterIds).toHaveLength(opened.baseCount);
		expect(countA1).toBe(opened.baseCount);
		expect(countA2).toBe(expectedTotal);
		expect(countAfterGrowth).toBe(expectedTotal);
		expect(idsB).toHaveLength(opened.baseCount);

		// Follow-up reads after another append read only what was appended (0 new whole-file reads).
		const appended3 = session.appendCustomEntry("post-read-growth", { n: 3 });
		const afterEntries = await session.getEntries();
		const afterCount = await session.reduceHistory(reducerA);
		expect(afterEntries).toHaveLength(expectedTotal + 1);
		expect(afterEntries.at(-1)?.id).toBe(appended3);
		expect(afterCount).toBe(expectedTotal + 1);
		expect(totalLoads).toBe(1);
	});

	it("keeps an idle compacted session at zero whole-file reads", async () => {
		const opened = await createCompactedSession(dir);
		session = opened.session;

		let loads = 0;
		restoreLoader = setSessionEntryLoaderForTesting((...args) => {
			loads++;
			return loadEntriesFromFileAsync(...args);
		});

		session.dropMaterializedCaches();
		expect(session.getEntryCount()).toBe(opened.baseCount);
		expect(session.getLeafId()).toBeTruthy();
		expect(session.getLeafEntry()).toBeTruthy();
		expect(session.getHeader()).toBeTruthy();
		await new Promise((resolve) => setTimeout(resolve, 25));

		expect(loads).toBe(0);
	});

	it("caches reduceHistory({ branch }) after a fallback read and keeps it warm across appends", async () => {
		const opened = await createCompactedSession(dir);
		session = opened.session;

		let loads = 0;
		let active = 0;
		let peakConcurrent = 0;
		restoreLoader = setSessionEntryLoaderForTesting(async (...args) => {
			loads++;
			active++;
			if (active > peakConcurrent) peakConcurrent = active;
			try {
				await new Promise((resolve) => setTimeout(resolve, 10));
				return await loadEntriesFromFileAsync(...args);
			} finally {
				active--;
			}
		});

		const branchReducer = idCountReducer();
		const tip = session.getLeafId()!;

		const [first, second] = await Promise.all([
			session.reduceHistory(branchReducer, { branch: tip }),
			session.reduceHistory(branchReducer, { branch: tip }),
		]);
		expect(first).toBe(second);
		expect(first).toBeGreaterThan(0);
		expect(peakConcurrent).toBe(1);
		expect(loads).toBe(1);

		// Appending a new entry does not alter the immutable ancestor chain to `tip`, and extending along the leaf stays O(delta).
		const nextTip = session.appendCustomEntry("branch-step", { step: 1 });
		expect(await session.reduceHistory(branchReducer, { branch: tip })).toBe(first);
		expect(await session.reduceHistory(branchReducer, { branch: nextTip })).toBe(first + 1);
		expect(loads).toBe(1);
	});

	it("keeps a shared fold alive when only one of two waiters aborts", async () => {
		const opened = await createCompactedSession(dir);
		session = opened.session;

		let loads = 0;
		let releaseRead: (() => void) | undefined;
		let readStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			readStarted = resolve;
		});

		restoreLoader = setSessionEntryLoaderForTesting(async (...args) => {
			loads++;
			readStarted();
			await new Promise<void>((resolve) => {
				releaseRead = resolve;
			});
			return loadEntriesFromFileAsync(...args);
		});

		const reducer = idCountReducer();
		const abortFirst = new AbortController();
		const p1 = session.reduceHistory(reducer, { signal: abortFirst.signal });
		await started;
		const p2 = session.reduceHistory(reducer);

		abortFirst.abort(new Error("caller-1-cancelled"));
		await expect(p1).rejects.toThrow("caller-1-cancelled");

		releaseRead?.();
		expect(await p2).toBe(opened.baseCount);
		expect(loads).toBe(1);
	});

	it("coalesces concurrent readCachedSessionSummary calls for the same session file", async () => {
		const opened = await createCompactedSession(dir);
		session = opened.session;
		const file = opened.file;
		const startCount = sessionSummaryStreamCount();

		const results = await Promise.all([
			readCachedSessionSummary(file),
			readCachedSessionSummary(file),
			readCachedSessionSummary(file),
			readCachedSessionSummary(file),
		]);
		expect(results.every((entry) => entry !== null)).toBe(true);
		expect(sessionSummaryStreamCount() - startCount).toBe(1);

		// After the file grows, a fresh burst of concurrent summary reads again runs at most one stream.
		appendFileSync(
			file,
			`${JSON.stringify({
				type: "custom",
				id: "s9978sum1",
				parentId: session.getLeafId(),
				timestamp: new Date().toISOString(),
				customType: "growth",
				data: { ok: true },
			})}\n`,
		);
		const afterGrowth = await Promise.all([
			readCachedSessionSummary(file),
			readCachedSessionSummary(file),
			readCachedSessionSummary(file),
		]);
		expect(afterGrowth.every((entry) => entry !== null)).toBe(true);
		expect(sessionSummaryStreamCount() - startCount).toBe(2);
	});
});
