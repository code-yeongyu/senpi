import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import {
	CURRENT_SESSION_VERSION,
	SessionManager,
	setSessionEntryLoaderForTesting,
} from "../../src/core/session-manager.ts";
import { loadEntriesFromFileAsync } from "../../src/core/session-entry-file.ts";
import { answerGetEntries } from "../../src/modes/rpc/get-entries-command.ts";

// senpi#9978: another session reads this one with `get_entries`. In a compacted session every such read loaded the whole
// file, and every page further back walked it from the start, so on a large session the reads outlived their askers and
// piled up. A page costs the page now; its answers are those of the walk over the whole history.

type Request = Omit<Parameters<typeof answerGetEntries>[1], "type">;
type Line = Record<string, unknown>;

const SESSION_ID = "01a00000-0000-7000-8000-000000000001";
const TIMESTAMP = "2026-01-01T00:00:00.000Z";
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const message = (id: string, parentId: string | null, text: string): Line => ({
	type: "message",
	id,
	parentId,
	timestamp: TIMESTAMP,
	message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
});

interface Shape {
	readonly older: number;
	readonly newer: number;
	readonly text?: (index: number) => string;
	readonly version?: number;
	/** Ids by position, where a row wants a certain one. */
	readonly ids?: Readonly<Record<number, string>>;
	readonly tail?: string;
}

/** A compacted session: `older` entries before the kept window, a compaction, `newer` entries after it. */
function sessionFile({ older, newer, text = (index) => `text ${index}`, version, ids = {}, tail = "" }: Shape): string {
	const dir = mkdtempSync(join(tmpdir(), "senpi-9978-pages-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const lines: Line[] = [
		{ type: "session", version: version ?? CURRENT_SESSION_VERSION, id: SESSION_ID, timestamp: TIMESTAMP, cwd: dir },
	];
	let parent: string | null = null;
	const add = (line: (id: string, parentId: string | null) => Line): string => {
		const index = lines.length - 1;
		const id = ids[index] ?? `e${String(index).padStart(6, "0")}`;
		lines.push(line(id, parent));
		parent = id;
		return id;
	};
	for (let index = 0; index < older; index++) add((id, parentId) => message(id, parentId, text(index)));
	const kept = add((id, parentId) => message(id, parentId, "kept"));
	add((id, parentId) => ({
		type: "compaction",
		id,
		parentId,
		timestamp: TIMESTAMP,
		summary: "summary",
		firstKeptEntryId: kept,
		tokensBefore: 1,
	}));
	for (let index = 0; index < newer; index++) add((id, parentId) => message(id, parentId, text(older + index)));
	const file = join(dir, `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`);
	writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n${tail}`);
	return file;
}

async function openSession(file: string): Promise<{ manager: SessionManager; ask: typeof ask; askWhole: typeof ask }> {
	const manager = await SessionManager.openAsync(file);
	cleanups.push(() => manager.dispose());
	const sessionOver = (sessionManager: SessionManager): AgentSession =>
		({ sessionManager, releaseFullHistoryView: () => manager.dropMaterializedCaches() }) as unknown as AgentSession;
	const ask = (request: Request) => answerGetEntries(sessionOver(manager), { type: "get_entries", ...request });
	// The same answer read the only other way: from the start of the whole history.
	const whole = new Proxy(manager, {
		get: (target, key) => {
			if (key === "walkHistory") return async () => ({ kind: "unavailable" });
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const askWhole = (request: Request) => answerGetEntries(sessionOver(whole), { type: "get_entries", ...request });
	return { manager, ask, askWhole };
}

/** Counts whole loads of a session file, and the bytes read through file handles, from here on. */
async function countReads(file: string): Promise<{ wholeLoads: () => number; bytes: () => number }> {
	let loads = 0;
	cleanups.push(
		setSessionEntryLoaderForTesting((...args) => {
			loads++;
			return loadEntriesFromFileAsync(...args);
		}),
	);
	const probe = await open(file, "r");
	const handles = Object.getPrototypeOf(probe) as FileHandle;
	await probe.close();
	let bytes = 0;
	const read = handles.read;
	vi.spyOn(handles, "read").mockImplementation(async function (this: FileHandle, ...args: unknown[]) {
		const result = await Reflect.apply(read, this, args);
		bytes += result.bytesRead;
		return result;
	});
	return { wholeLoads: () => loads, bytes: () => bytes };
}

const succeeded = (answer: Awaited<ReturnType<typeof answerGetEntries>>) => {
	if (!answer.success || answer.command !== "get_entries") throw new Error(JSON.stringify(answer));
	return answer.data;
};

describe("a page of a large compacted session", () => {
	const large: Shape = { older: 8_000, newer: 5, text: (index) => `${index} ${"x".repeat(1_500)}` };

	it("is read without loading the session file, however many ask at once and while entries are appended", async () => {
		const file = sessionFile(large);
		const { manager, ask } = await openSession(file);
		const reads = await countReads(file);

		const answers = await Promise.all(
			Array.from({ length: 12 }, (_, index) => {
				if (index % 3 === 0) manager.appendCustomEntry("probe", { index });
				return ask({ tail: 60 });
			}),
		);

		expect(answers.map((answer) => succeeded(answer).entries.length)).toEqual(Array(12).fill(60));
		expect(reads.wholeLoads()).toBe(0);
		expect(reads.bytes()).toBeLessThan(statSync(file).size);
	});

	it("costs the page on every step of a walk back", async () => {
		const file = sessionFile(large);
		const { ask } = await openSession(file);
		const reads = await countReads(file);

		let before: string | undefined;
		const seen: string[] = [];
		for (let step = 0; step < 10; step++) {
			const page = succeeded(await ask({ tail: 20, ...(before === undefined ? {} : { before }) }));
			seen.unshift(...page.entries.map((entry) => entry.id));
			before = page.next_before;
		}

		expect(new Set(seen).size).toBe(200);
		expect(reads.wholeLoads()).toBe(0);
		expect(reads.bytes()).toBeLessThan(statSync(file).size);
	});

	it("holds no body of a page it gave out, however many pages were read", async () => {
		setFlagsFromString("--expose_gc");
		const collect: () => void = runInNewContext("gc");
		const heldBytes = () => {
			collect();
			return process.memoryUsage().heapUsed;
		};
		const { ask } = await openSession(
			sessionFile({ older: 400, newer: 5, text: (index) => `${index} ${"x".repeat(100_000)}` }),
		);
		let before = succeeded(await ask({ tail: 2 })).next_before;
		const atRest = heldBytes();

		let pages = 0;
		while (before !== undefined && pages < 150) {
			before = succeeded(await ask({ tail: 2, before })).next_before;
			pages++;
		}

		expect(pages).toBe(150);
		// 150 bodies are 15 MB.
		expect(heldBytes() - atRest).toBeLessThan(4_000_000);
	});

	it("isn't read on once the caller has enough", async () => {
		const { manager } = await openSession(sessionFile({ older: 40, newer: 5 }));
		for (const from of ["oldest", "newest"] as const) {
			let offered = 0;
			await manager.walkHistory({ from }, () => ++offered < 9);
			expect({ from, offered }).toEqual({ from, offered: 9 });
		}
	});

	it("gives a snapshot its newest entries without loading the session file", async () => {
		const file = sessionFile(large);
		const { manager } = await openSession(file);
		const reads = await countReads(file);

		const newest: string[] = [];
		for await (const entry of manager.entries({ tail: 100 })) newest.push(entry.id);

		expect(newest).toHaveLength(100);
		expect(newest.at(-1)).toBe(manager.getLeafId());
		expect(reads.wholeLoads()).toBe(0);
	});
});

describe("the answers are those of a walk over the whole history", () => {
	const BLOCK = 256 * 1024;
	const shapes: Readonly<Record<string, Shape>> = {
		"a window of few entries": { older: 40, newer: 6 },
		"a line longer than one block": {
			older: 12,
			newer: 3,
			text: (index) => (index % 5 === 2 ? "y".repeat(BLOCK + 77) : `short ${index}`),
		},
		"a character cut by a block's edge": {
			older: 30,
			newer: 3,
			text: (index) => `${"z".repeat(index % 4)}${"한국어 텍스트 ".repeat(1_500)}`,
		},
		"a half last line": { older: 20, newer: 4, tail: '{"type":"message","id":"torn","par' },
		"an id that occurs twice": { older: 24, newer: 5, ids: { 4: "twice", 15: "twice" } },
		"an id that occurs before and in the window": { older: 24, newer: 5, ids: { 4: "twice", 28: "twice" } },
		"a file of an older version": { older: 24, newer: 5, version: CURRENT_SESSION_VERSION - 1 },
	};
	const named = ["e000000", "e000003", "twice", "e000014", "e000018", "e000022", "torn", "nowhere"];
	const requests: Request[] = [
		{},
		{ limit: 7 },
		{ tail: 7 },
		{ tail: 500 },
		{ maxBytes: 900 },
		{ tail: 7, maxBytes: 900 },
		{ limit: 0 },
	];
	for (const id of named) {
		requests.push(
			{ before: id, tail: 5 },
			{ before: id, limit: 5 },
			{ since: id, tail: 5 },
			{ since: id, limit: 5 },
			{ since: id },
		);
		for (const other of named)
			requests.push({ since: id, before: other, tail: 4 }, { since: id, before: other, limit: 4 });
	}

	it.each(Object.entries(shapes))("%s", async (_name, shape) => {
		const { manager, ask, askWhole } = await openSession(sessionFile(shape));
		manager.appendCustomEntry("probe", { appended: true });
		const newest = manager.getLeafId() ?? "";

		for (const request of [...requests, { before: newest, tail: 9 }, { since: newest }]) {
			const answer = await ask(request);
			expect({ request, answer }).toEqual({ request, answer: await askWhole(request) });
		}
	});

	it("in a session compacted since it was opened, with an entry its file doesn't hold yet", async () => {
		const { manager, ask, askWhole } = await openSession(sessionFile({ older: 40, newer: 30 }));
		manager.appendCompaction("again", "e000050", 100);
		manager.appendCustomEntry("probe", { appended: true });

		for (const request of [...requests, { before: "e000049", tail: 20 }, { before: "e000051", tail: 20 }]) {
			const answer = await ask(request);
			expect({ request, answer }).toEqual({ request, answer: await askWhole(request) });
		}
	});

	it("holds the history of its call when another compaction and appends come during the walk", async () => {
		const file = sessionFile({ older: 400, newer: 60, text: (index) => `${index} ${"w".repeat(4_000)}` });
		const { manager, ask, askWhole } = await openSession(file);
		const expected = succeeded(await askWhole({ tail: 200 }));

		const pending = ask({ tail: 200 });
		manager.appendCustomEntry("probe", { appended: true });
		manager.appendCompaction("again", "e000440", 100);
		manager.appendCustomEntry("probe", { appended: true });

		expect(succeeded(await pending)).toEqual(expected);
	});

	it("reads a line another writer appended to the file no differently", async () => {
		const file = sessionFile({ older: 40, newer: 6 });
		const { ask, askWhole } = await openSession(file);
		appendFileSync(file, `${JSON.stringify(message("foreign", "e000047", "not in this session's history"))}\n`);

		expect(await ask({ tail: 20 })).toEqual(await askWhole({ tail: 20 }));
	});
});

describe("a load that restores bodies", () => {
	it("isn't joined for an entry appended after it read the file", async () => {
		const file = sessionFile({ older: 6, newer: 2 });
		const { manager } = await openSession(file);
		const user = (text: string) => ({
			role: "user" as const,
			content: [{ type: "text" as const, text }],
			timestamp: 1,
		});
		const texts = ["a", "b"].map((letter) => letter.repeat(64 * 1024));
		const [firstText = "", secondText = ""] = texts;
		// A compaction moves the bodies the mirror holds to files beside the session; without them only the session file has them.
		const loseBodies = () => {
			manager.appendCompaction("again", first, 1);
			rmSync(join(dirname(file), "resident-blobs"), { recursive: true, force: true });
		};
		const first = manager.appendMessage(user(firstText));
		loseBodies();
		let fileRead = (): void => {};
		let goOn = (): void => {};
		const firstLoadRead = new Promise<void>((resolve) => {
			fileRead = resolve;
		});
		const released = new Promise<void>((resolve) => {
			goOn = resolve;
		});
		let loads = 0;
		cleanups.push(
			setSessionEntryLoaderForTesting(async (...args) => {
				const isFirst = ++loads === 1;
				const entries = await loadEntriesFromFileAsync(...args);
				if (isFirst) {
					fileRead();
					await released;
				}
				return entries;
			}),
		);

		const readingFirst = manager.getEntry(first);
		await firstLoadRead;
		const second = manager.appendMessage(user(secondText));
		loseBodies();
		const readingSecond = manager.getEntry(second);
		goOn();

		expect(await readingFirst).toMatchObject({ message: { content: [{ text: firstText }] } });
		expect(await readingSecond).toMatchObject({ message: { content: [{ text: secondText }] } });
	});
});
