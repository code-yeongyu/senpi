import { appendFileSync, chmodSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openSessionStore, openSyncSessionStore } from "../../../agent/src/durable/session-store.ts";
import {
	createMemoryStoreMedium,
	type MemoryStoreMedium,
	openMemoryStore,
} from "../../../agent/src/durable/store-memory.ts";
import { makeTempDir } from "../../../../scripts/vitest-temp.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { advanceSessionFence, SessionFencedError } from "../../src/core/session-write-fence.ts";
import { DurableSessionBinding, type ProjectionWarning } from "../../src/core/session-store/durable-binding.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

let dir: string;
let medium: MemoryStoreMedium;

beforeEach(async () => {
	dir = makeTempDir(join(tmpdir(), "s20b-durable-"));
	medium = createMemoryStoreMedium();
	await openMemoryStore(medium).claim(0, 1);
});

afterEach(() => {
	chmodSync(dir, 0o755);
});

async function durableSession(path?: string): Promise<{ session: SessionManager; warnings: ProjectionWarning[] }> {
	const session = path === undefined ? SessionManager.create(dir, dir) : SessionManager.open(path, dir);
	const warnings: ProjectionWarning[] = [];
	session.onProjectionWarning((warning) => warnings.push(warning));
	await session.bindDurableStore({ store: openMemoryStore(medium), epoch: 1 });
	return { session, warnings };
}

async function storeImage(sessionId: string): Promise<string> {
	const stored = await openSessionStore(openMemoryStore(medium), 1).load(sessionId);
	if (stored === undefined) throw new Error(`the store holds no session ${sessionId}`);
	return [JSON.stringify(stored.header), ...stored.entries.map((entry) => entry.line)]
		.map((line) => `${line}\n`)
		.join("");
}

function fileOf(session: SessionManager): string {
	const file = session.getSessionFile();
	if (file === undefined) throw new Error("the session has no file");
	return file;
}

describe("a SessionManager bound to the durable store (S20b)", () => {
	it.each(["repair", "reopen"])("preserves a peer append before stale projection on %s", async (mode) => {
		const { session } = await durableSession();
		session.appendMessage(userMsg("question"));
		await session.settleDurableProjection();
		const path = fileOf(session);
		chmodSync(path, 0o444);
		const missing = session.appendMessage(assistantMsg("store only"));
		chmodSync(path, 0o644);
		const other = SessionManager.open(path);
		const peer = other.appendMessage(userMsg("peer"));
		other.dispose();
		if (mode === "repair") {
			session.appendCustomEntry("note", { after: true });
			await session.settleDurableProjection();
		} else {
			await durableSession(path);
		}
		const ids = (await SessionManager.open(path).getEntries()).map((entry) => entry.id);
		expect(ids).toEqual(expect.arrayContaining([missing, peer]));
		expect(new Set(ids).size).toBe(ids.length);
		expect(await storeImage(session.getSessionId())).toBe(readFileSync(path, "utf8"));
	});

	it("commits every write to the store and projects the JSONL byte for byte", async () => {
		const { session, warnings } = await durableSession();

		const question = session.appendMessage(userMsg("question"));
		session.appendCustomEntry("note", { n: 1 });
		session.appendMessage(assistantMsg("answer"));
		session.appendLabelChange(question, "start");
		session.appendSessionInfo("durable parity");
		await session.settleDurableProjection();

		expect(warnings).toEqual([]);

		const file = fileOf(session);
		expect(readFileSync(file, "utf8")).toBe(await storeImage(session.getSessionId()));
		expect(await SessionManager.open(file, dir).getEntries()).toEqual(await session.getEntries());
	});

	// #5955 review: a burst of appends (a message and its tool result) commits before the ledger records run, so only
	// the last one is recorded; the chain must still cover the whole burst, or the next import takes the rewrite path and
	// erases what a co-bound process appended to the store.
	it("keeps a co-bound peer's entry when the file is reopened after a burst of appends", async () => {
		const { session, warnings } = await durableSession();
		session.appendMessage(userMsg("question"));
		session.appendMessage(assistantMsg("answer"));
		await session.settleDurableProjection();
		// The file exists now; the next turn's entries are separate appends, committed before any ledger record runs.
		session.appendMessage(userMsg("follow-up"));
		session.appendMessage(assistantMsg("second answer"));
		await session.settleDurableProjection();
		const sessionId = session.getSessionId();
		const stored = await openSessionStore(openMemoryStore(medium), 1).load(sessionId);
		if (stored === undefined) throw new Error("the session was not stored");
		const peer = await openSyncSessionStore(openMemoryStore(medium), 1).open(sessionId, stored.header);
		const peerLine = JSON.stringify({ type: "custom", id: "peer-1", parentId: null, customType: "peer" });
		peer.appendSync([{ key: "peer-1", line: peerLine }]);
		// Another writer then grows the file, so the reopen imports it.
		const lastId = session.getLeafId();
		appendFileSync(
			fileOf(session),
			`${JSON.stringify({ type: "custom", id: "outside-1", parentId: lastId, customType: "outside" })}\n`,
		);

		await durableSession(fileOf(session));

		expect(warnings).toEqual([]);
		const reloaded = await openSessionStore(openMemoryStore(medium), 1).load(sessionId);
		expect(reloaded?.entries.map((entry) => entry.key)).toEqual(expect.arrayContaining(["peer-1", "outside-1"]));
	});

	it("keeps a co-bound peer's entry when an append overtook a repair before its record (#6042)", async () => {
		const session = SessionManager.create(dir, dir);
		const store = openMemoryStore(medium);
		const { commitSync } = store;
		let overtake: (() => void) | undefined;
		// The repair takes the stale mark away and then awaits the file's stamp: the append lands in between.
		store.commitSync = (...args) => {
			const result = commitSync.apply(store, args);
			const append = overtake;
			if (append !== undefined && args[1].some((op) => op.op === "delete")) {
				overtake = undefined;
				queueMicrotask(append);
			}
			return result;
		};
		await session.bindDurableStore({ store, epoch: 1 });
		session.appendMessage(userMsg("question"));
		await session.settleDurableProjection();
		const path = fileOf(session);
		chmodSync(path, 0o444);
		session.appendMessage(assistantMsg("store only"));
		chmodSync(path, 0o644);
		overtake = () => session.appendMessage(userMsg("overtakes the repair"));
		session.appendCustomEntry("note", { repairs: true });
		await session.settleDurableProjection();
		expect(overtake).toBeUndefined();
		await session.settleDurableProjection();

		const sessionId = session.getSessionId();
		const stored = await openSessionStore(openMemoryStore(medium), 1).load(sessionId);
		if (stored === undefined) throw new Error("the session was not stored");
		const peer = await openSyncSessionStore(openMemoryStore(medium), 1).open(sessionId, stored.header);
		const peerLine = JSON.stringify({ type: "custom", id: "peer-1", parentId: null, customType: "peer" });
		peer.appendSync([{ key: "peer-1", line: peerLine }]);
		const outside = { type: "custom", id: "outside-1", parentId: session.getLeafId(), customType: "outside" };
		appendFileSync(path, `${JSON.stringify(outside)}\n`);

		await durableSession(path);

		const reloaded = await openSessionStore(openMemoryStore(medium), 1).load(sessionId);
		expect(reloaded?.entries.map((entry) => entry.key)).toEqual(expect.arrayContaining(["peer-1", "outside-1"]));
	});

	it.each(["repair", "whole write"])(
		"keeps a co-bound peer's entry when the file is written anew during the record of an older %s (#6042)",
		async (older) => {
			const store = openMemoryStore(medium);
			const { commit } = store;
			let overtake: (() => void) | undefined;
			// The older image's ledger record is stored, but its writer has not gone on yet.
			store.commit = async (...args) => {
				const result = await commit.apply(store, args);
				const newer = overtake;
				overtake = undefined;
				newer?.();
				return result;
			};
			const path = join(dir, "session.jsonl");
			const sessionId = "6042-older-record";
			const header = JSON.stringify({
				type: "session",
				version: 3,
				id: sessionId,
				timestamp: new Date(0).toISOString(),
				cwd: dir,
			});
			const entry = (id: string, parentId: string | null) => ({
				key: id,
				line: JSON.stringify({
					type: "custom",
					id,
					parentId,
					timestamp: new Date(0).toISOString(),
					customType: "note",
				}),
			});
			const [first, second, third] = [entry("first", null), entry("second", "first"), entry("third", "first")];
			const { session: binding } = await DurableSessionBinding.open(
				{ store, epoch: 1 },
				path,
				sessionId,
				header,
				() => {},
				{
					beforeWrite: () => {},
					afterReplace: () => {},
				},
			);
			const writeAnew = (...entries: ReturnType<typeof entry>[]) => {
				binding.commitRewrite(header, entries);
				writeFileSync(path, [header, ...entries.map(({ line }) => line), ""].join("\n"));
				binding.recordWhole(path);
			};
			writeAnew(first);
			await binding.settled();
			const newer = () => {
				writeAnew(first);
				binding.commitAppend([third]);
				appendFileSync(path, `${third.line}\n`);
				binding.projected(path, third);
			};
			if (older === "repair") {
				binding.commitAppend([second]);
				overtake = newer;
				binding.markProjectionStale(path);
			} else {
				overtake = newer;
				writeAnew(first, second);
			}
			for (let turn = 0; turn < 3; turn++) await binding.settled();
			expect(overtake).toBeUndefined();

			const peer = await openSyncSessionStore(openMemoryStore(medium), 1).open(sessionId, JSON.parse(header));
			peer.appendSync([entry("peer", "third")]);
			appendFileSync(path, `${entry("outside", "third").line}\n`);
			await durableSession(path);

			const reloaded = await openSessionStore(openMemoryStore(medium), 1).load(sessionId);
			expect(reloaded?.entries.map(({ key }) => key).sort()).toEqual(["first", "outside", "peer", "third"]);
		},
	);

	it.each([0, 1, 2, 5, 20])(
		"raises no warning when a write lands %i microtasks after a successful projection",
		async (yields) => {
			const { session, warnings } = await durableSession();
			session.appendMessage(userMsg("question"));
			for (let index = 0; index < yields; index++) await Promise.resolve();
			session.appendMessage(assistantMsg("answer"));
			await session.settleDurableProjection();

			expect(warnings).toEqual([]);
			expect(readFileSync(fileOf(session), "utf8")).toBe(await storeImage(session.getSessionId()));
		},
	);

	it("keeps the first entry when the session file cannot be created, warns, and projects it once the directory is writable", async () => {
		const { session, warnings } = await durableSession();
		chmodSync(dir, 0o555);
		try {
			expect(() => session.appendMessage(userMsg("question"))).not.toThrow();
		} finally {
			chmodSync(dir, 0o755);
		}
		expect(warnings.map((warning) => warning.code)).toEqual(["EACCES"]);
		expect(await session.getEntries()).toHaveLength(1);

		session.appendMessage(assistantMsg("answer"));
		await session.settleDurableProjection();

		expect(warnings).toHaveLength(1);
		expect(readFileSync(fileOf(session), "utf8")).toBe(await storeImage(session.getSessionId()));
	});

	it("commits to the store the writes that landed while the bind was still pending", async () => {
		const session = SessionManager.create(dir, dir);
		const warnings: ProjectionWarning[] = [];
		session.onProjectionWarning((warning) => warnings.push(warning));
		const bound = session.bindDurableStore({ store: openMemoryStore(medium), epoch: 1 });
		session.appendMessage(userMsg("written while the bind was pending"));
		await bound;
		session.appendMessage(assistantMsg("after the bind"));
		await session.settleDurableProjection();

		expect(warnings).toEqual([]);
		const image = await storeImage(session.getSessionId());
		expect(image).toContain("written while the bind was pending");
		expect(readFileSync(fileOf(session), "utf8")).toBe(image);
	});

	// senpi#8483: a bind racing an append must not replace the full store with the compacted tail.
	it("preserves every original row when a custody append races binding a compacted session", async () => {
		const session = SessionManager.create(dir, dir);
		session.appendMessage(userMsg("before the window"));
		session.appendCustomEntry("session-lifecycle", { seq: 1 });
		const keep = session.appendMessage(assistantMsg("kept reply"));
		session.appendCompaction("summary", keep, 42);
		const path = fileOf(session);
		const prefix = readFileSync(path, "utf8");

		const bound = session.bindDurableStore({ store: openMemoryStore(medium), epoch: 1 });
		const custody = session.appendCustomEntry("work-custody", { id: "delivery" });
		await bound;
		await session.settleDurableProjection();

		const image = await storeImage(session.getSessionId());
		expect(image).toBe(readFileSync(path, "utf8"));
		expect(image.startsWith(prefix)).toBe(true);
		expect(SessionManager.open(path).getLeafId()).toBe(custody);
	});

	it("refuses to attach the binding when the manager moved to a new session while the bind was pending", async () => {
		const session = SessionManager.create(dir, dir);
		session.appendMessage(userMsg("old question"));
		const oldId = session.getSessionId();
		const bound = session.bindDurableStore({ store: openMemoryStore(medium), epoch: 1 });
		session.newSession();

		await expect(bound).rejects.toThrow("moved to another file while it was being bound");

		session.appendMessage(userMsg("new question"));
		session.appendMessage(assistantMsg("new answer"));
		expect(await storeImage(oldId)).toContain("old question");
		expect(await storeImage(oldId)).not.toContain("new question");
	});

	it("never reprojects over a fenced session file: the bind is refused and the file is left as it was", async () => {
		const { session } = await durableSession();
		session.appendMessage(userMsg("question"));
		const file = fileOf(session);
		chmodSync(file, 0o444);
		session.appendMessage(assistantMsg("stored, not projected"));
		chmodSync(file, 0o644);
		const before = readFileSync(file, "utf8");

		const reopened = SessionManager.open(file, dir);
		await advanceSessionFence(file);

		await expect(reopened.bindDurableStore({ store: openMemoryStore(medium), epoch: 1 })).rejects.toThrow(
			SessionFencedError,
		);
		expect(readFileSync(file, "utf8")).toBe(before);
	});

	it("leaves the original stored session untouched when the bound manager branches into a new session (#5897 review)", async () => {
		const { session } = await durableSession();
		session.appendMessage(userMsg("one"));
		const keep = session.appendMessage(assistantMsg("two"));
		session.appendMessage(userMsg("three"));
		session.appendMessage(assistantMsg("four"));
		await session.settleDurableProjection();
		const originalId = session.getSessionId();
		const before = await storeImage(originalId);

		await session.createBranchedSession(keep);
		session.appendMessage(userMsg("on the branch"));
		await session.settleDurableProjection();

		expect(session.getSessionId()).not.toBe(originalId);
		expect(await storeImage(originalId)).toBe(before);
	});

	it("stays bound across a reload of the same session file (#5897 review)", async () => {
		const { session, warnings } = await durableSession();
		session.appendMessage(userMsg("question"));
		session.reloadFromDisk();

		session.appendMessage(assistantMsg("after the reload"));
		await session.settleDurableProjection();

		expect(warnings).toEqual([]);
		expect(await storeImage(session.getSessionId())).toContain("after the reload");
		expect(readFileSync(fileOf(session), "utf8")).toBe(await storeImage(session.getSessionId()));
	});

	it("throws a store refusal on the same call and takes nothing", async () => {
		const { session } = await durableSession();
		session.appendMessage(userMsg("question"));
		const file = fileOf(session);
		const before = readFileSync(file, "utf8");
		const entries = await session.getEntries();
		await openMemoryStore(medium).claim(1, 2);

		expect(() => session.appendMessage(assistantMsg("answer"))).toThrow();

		expect(await session.getEntries()).toEqual(entries);
		expect(readFileSync(file, "utf8")).toBe(before);
	});

	it("keeps an entry whose projection failed, warns with the path and errno, and the next write rewrites the JSONL", async () => {
		const { session, warnings } = await durableSession();
		session.appendMessage(userMsg("question"));
		const file = fileOf(session);
		chmodSync(file, 0o444);

		const id = session.appendMessage(assistantMsg("answer"));

		expect((await session.getEntries()).map((entry) => entry.id)).toContain(id);
		expect(warnings).toEqual([expect.objectContaining({ path: file, code: "EACCES" })]);
		session.appendCustomEntry("note", { after: true });
		await session.settleDurableProjection();
		expect(readFileSync(file, "utf8")).toBe(await storeImage(session.getSessionId()));
	});

	it("warns on every write while the projection keeps failing", async () => {
		const { session, warnings } = await durableSession();
		session.appendMessage(userMsg("question"));
		chmodSync(fileOf(session), 0o444);
		chmodSync(dir, 0o555);

		session.appendMessage(assistantMsg("one"));
		session.appendMessage(assistantMsg("two"));
		await session.settleDurableProjection();

		expect(warnings.map((warning) => warning.code)).toEqual(["EACCES", "EACCES"]);
		session.appendMessage(assistantMsg("three"));
		await session.settleDurableProjection();
		expect(warnings.map((warning) => warning.code)).toEqual(["EACCES", "EACCES", "EACCES"]);
	});

	it("reprojects the JSONL from the store on the next open after a crash between the commit and the projection", async () => {
		const first = await durableSession();
		first.session.appendMessage(userMsg("question"));
		const file = fileOf(first.session);
		chmodSync(file, 0o444);
		chmodSync(dir, 0o555);
		const lost = first.session.appendMessage(assistantMsg("answer"));
		const sessionId = first.session.getSessionId();
		chmodSync(dir, 0o755);
		chmodSync(file, 0o644);

		const reopened = await durableSession(file);

		expect((await reopened.session.getEntries()).map((entry) => entry.id)).toContain(lost);
		expect(readFileSync(file, "utf8")).toBe(await storeImage(sessionId));
	});
});
