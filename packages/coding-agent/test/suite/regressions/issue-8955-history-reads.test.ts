import { type FileHandle, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HistoryReducer } from "../../../src/core/session-history-reduce.ts";
import {
	SessionDisposedError,
	type SessionEntry,
	SessionManager,
	SessionTranscriptUnreadableError,
} from "../../../src/core/session-manager.ts";
import { SessionPageReader } from "../../../src/core/session-page-reader.ts";

// senpi#8955: a cold reduction may read bytes ahead, but it must still deliver one checked body at a time.
let dir = "";
let path = "";
let manager: SessionManager | undefined;
const header = JSON.stringify({ type: "session", version: 3, id: "s8955", timestamp: "2026-01-01T00:00:00.000Z" });
const id = (index: number) => (index + 1).toString(16).padStart(8, "0");
const text = (index: number) => `row ${index}: \\ " \r\n 🚲 漢字`.repeat(24);
const entry = (body: string, index: number) =>
	JSON.stringify({
		type: "message",
		id: id(index),
		parentId: index === 0 ? null : id(index - 1),
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "user", content: body, timestamp: index },
	});
const bodyOf = (row: SessionEntry) =>
	row.type === "message" && row.message.role === "user" ? row.message.content : undefined;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "session-8955-"));
	path = join(dir, "session.jsonl");
});
afterEach(async () => {
	manager?.dispose();
	manager = undefined;
	vi.restoreAllMocks();
	await rm(dir, { recursive: true, force: true });
});

async function session(rows: readonly string[]) {
	await writeFile(path, [header, ...rows].join("\r\n"));
	manager = await SessionManager.openAsync(path, dir);
	return manager;
}

async function observeReads() {
	const handle = await open(path, "r");
	const prototype: FileHandle = Object.getPrototypeOf(handle);
	await handle.close();
	return vi.spyOn(prototype, "read");
}

function spans(calls: readonly (readonly unknown[])[]) {
	return calls.map(([, , size, start]) => {
		if (typeof size !== "number" || typeof start !== "number") throw new Error("expected a positioned read");
		return { start, size };
	});
}

const count: HistoryReducer<number> = {
	initial: () => 0,
	add: (n) => n + 1,
};

it("shares bounded reads across a fold and parses each escaped line only at its turn", async () => {
	const bodies = Array.from({ length: 650 }, (_, i) => text(i));
	const rows = bodies.map(entry);
	const opened = await session(rows);
	const reads = await observeReads();
	const logical = vi.spyOn(SessionPageReader.prototype, "readLines");
	const seen = await opened.reduceHistory({
		initial: () => 0,
		add(i, row) {
			expect(logical.mock.calls).toHaveLength(i + 1);
			expect(bodyOf(row)).toBe(bodies[i]);
			return i + 1;
		},
	});
	expect(seen).toBe(bodies.length);
	expect(opened.holdsMaterializedHistory()).toBe(false);
	const ranges = spans(reads.mock.calls);
	expect(ranges.length).toBeGreaterThan(1);
	expect(ranges.length).toBeLessThan(20);
	let next = Buffer.byteLength(header) + 2;
	for (const { start, size } of ranges) {
		expect(start).toBe(next);
		expect(size).toBeLessThanOrEqual(256 * 1024);
		next += size;
	}
	expect(next).toBe(Buffer.byteLength([header, ...rows].join("\r\n")));
});

it("does not reread a split line or let a large body grow later read requests", async () => {
	const bodies = [text(0), "🌐".repeat(150_000), ...Array.from({ length: 600 }, (_, i) => text(i + 2))];
	const rows = bodies.map(entry);
	const opened = await session(rows);
	const reads = await observeReads();
	const seen = await opened.reduceHistory({
		initial: () => 0,
		add(i, row) {
			expect(bodyOf(row)).toBe(bodies[i]);
			return i + 1;
		},
	});
	expect(seen).toBe(bodies.length);
	const ranges = spans(reads.mock.calls);
	expect(ranges.filter(({ size }) => size > 256 * 1024)).toHaveLength(1);
	expect(ranges.length).toBeLessThan(20);
	for (const [i, { start, size }] of ranges.entries()) {
		const next = ranges[i + 1];
		if (next) expect(start + size).toBeLessThanOrEqual(next.start);
	}
});

it("keeps iterator, tail, and branch reads confined to the selected rows", async () => {
	const rows = Array.from({ length: 25 }, (_, i) => entry(text(i), i));
	const opened = await session(rows);
	const reads = await observeReads();
	const iterator = opened.entries();
	expect((await iterator.next()).value?.id).toBe(id(0));
	rows[1] = entry(text(1).replaceAll("row", "new"), 1);
	await writeFile(path, [header, ...rows].join("\r\n"));
	const second = (await iterator.next()).value;
	expect(second && bodyOf(second)).toBe(text(1).replaceAll("row", "new"));
	await iterator.return?.();
	for await (const row of opened.entries({ tail: 1 })) expect(row.id).toBe(id(24));
	expect(await opened.reduceHistory(count, { branch: id(1) })).toBe(2);
	expect(spans(reads.mock.calls).map(({ size }) => size)).toEqual(
		[0, 1, 24, 0, 1].map((i) => Buffer.byteLength((rows[i] ?? "") + (i + 1 < rows.length ? "\r" : ""))),
	);
});

it("reindexes a moved final line once and does not serve the old range on retry", async () => {
	const rows = Array.from({ length: 7 }, (_, i) => entry(text(i), i));
	const opened = await session(rows);
	const shifted = [header, ...rows.slice(0, -1), entry("other", 8), rows.at(-1)];
	await writeFile(path, shifted.join("\r\n"));
	const reindex = vi.spyOn(SessionPageReader.prototype, "lineRanges");
	const result = await opened.reduceHistory({
		initial: (): string[] => [],
		add(found, row) {
			found.push(String(bodyOf(row)));
			return found;
		},
	});
	expect(result).toEqual(rows.map((_, i) => text(i)));
	expect(reindex).toHaveBeenCalledTimes(1);
});

it("reports a truncated row only after delivering the complete prefix and retries a new fold", async () => {
	const rows = Array.from({ length: 5 }, (_, i) => entry(text(i), i));
	const opened = await session(rows);
	await writeFile(path, [header, ...rows.slice(0, 2), "{"].join("\r\n"));
	const reindex = vi.spyOn(SessionPageReader.prototype, "lineRanges");
	const seen: string[] = [];
	const reducer: HistoryReducer<number> = {
		initial: () => 0,
		add(n, row) {
			seen.push(row.id);
			return n + 1;
		},
	};
	const pending = opened.reduceHistory(reducer);
	await expect(pending).rejects.toBeInstanceOf(SessionTranscriptUnreadableError);
	await expect(pending).rejects.toMatchObject({ entryId: id(2) });
	expect(seen).toEqual([id(0), id(1)]);
	expect(reindex).toHaveBeenCalledTimes(1);
	await writeFile(path, [header, ...rows].join("\r\n"));
	expect(await opened.reduceHistory(reducer)).toBe(rows.length);
	expect(seen.slice(2)).toEqual(rows.map((_, i) => id(i)));
});

it("aborts between adjacent rows without publishing a partial memo or sharing bytes with the next fold", async () => {
	const rows = Array.from({ length: 12 }, (_, i) => entry(text(i), i));
	const opened = await session(rows);
	const abort = new AbortController();
	const reason = new Error("stop here");
	const logical = vi.spyOn(SessionPageReader.prototype, "readLines");
	const reducer: HistoryReducer<string[]> = {
		initial: () => [],
		add(result, row) {
			result.push(String(bodyOf(row)));
			if (result.length === 2) abort.abort(reason);
			return result;
		},
	};
	await expect(opened.reduceHistory(reducer, { signal: abort.signal })).rejects.toBe(reason);
	expect(logical.mock.calls).toHaveLength(2);
	rows[2] = entry(text(2).replaceAll("row", "new"), 2);
	await writeFile(path, [header, ...rows].join("\r\n"));
	const restored = await opened.reduceHistory(reducer);
	expect(restored).toHaveLength(rows.length);
	expect(restored[2]).toBe(text(2).replaceAll("row", "new"));
});

it("shares one pass across cold reducers and publishes none if priming fails", async () => {
	const bodies = Array.from({ length: 24 }, (_, i) => text(i));
	const opened = await session(bodies.map(entry));
	const reads = await observeReads();
	const failure = new Error("reject the second row");
	let reject = true;
	const collect: HistoryReducer<string[]> = {
		initial: () => [],
		add(found, row) {
			if (reject && row.id === id(1)) throw failure;
			found.push(String(bodyOf(row)));
			return found;
		},
	};
	await expect(opened.primeHistory([count, collect])).rejects.toBe(failure);
	expect(opened.peekHistory(count)).toBeUndefined();
	expect(opened.peekHistory(collect)).toBeUndefined();
	expect(reads.mock.calls).toHaveLength(1);

	reject = false;
	await opened.primeHistory([count, collect]);
	expect(opened.peekHistory(count)).toBe(bodies.length);
	expect(opened.peekHistory(collect)).toEqual(bodies);
	await opened.primeHistory([count, collect]);
	expect(await opened.reduceHistory(count)).toBe(bodies.length);
	expect(reads.mock.calls).toHaveLength(2);
	expect(opened.holdsMaterializedHistory()).toBe(false);
});

it("discards buffered rows on disposal and opens a fresh reader on retry", async () => {
	const rows = Array.from({ length: 5 }, (_, i) => entry(text(i), i));
	const opened = await session(rows);
	const seen: string[] = [];
	const reducer: HistoryReducer<number> = {
		initial: () => 0,
		add(n, row) {
			seen.push(String(bodyOf(row)));
			if (seen.length === 1) opened.dispose();
			return n + 1;
		},
	};
	await expect(opened.reduceHistory(reducer)).rejects.toBeInstanceOf(SessionDisposedError);
	expect(seen).toEqual([text(0)]);
	rows[1] = entry(text(1).replaceAll("row", "new"), 1);
	await writeFile(path, [header, ...rows].join("\r\n"));
	expect(await opened.reduceHistory(reducer)).toBe(rows.length);
	expect(seen.slice(1)).toEqual([text(0), text(1).replaceAll("row", "new"), text(2), text(3), text(4)]);
});
