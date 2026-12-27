import {
	appendFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import { lockTranscript, withTranscriptLock } from "../../../src/core/session-file-lock.ts";
import { withSessionStoreLocks } from "../../../src/core/file-lock.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";

// senpi#8483: the TUI that created the header can close with an older view than the writer.
async function started() {
	const dir = makeTempDir(join(tmpdir(), "live-transcript-"));
	const owner = SessionManager.create(dir, dir);
	await owner.persistHeaderNow();
	const file = owner.getSessionFile();
	if (!file) throw new Error("expected a session file");
	return { owner, file };
}

it.skipIf(process.platform === "win32").each(["direct", "host"])(
	"excludes an alias and the original in both writer directions (%s)",
	async (mode) => {
		const { file } = await started();
		const alias = `${file}.alias`;
		symlinkSync(file, alias);
		const exercise = async () => {
			const writer = SessionManager.open(alias);
			const original = readFileSync(file);
			await withTranscriptLock(file, async () => {
				expect(() => writer.appendCustomEntry("peer", {})).toThrow(expect.objectContaining({ code: "ELOCKED" }));
			});
			const release = lockTranscript(alias);
			try {
				await expect(withTranscriptLock(alias, async () => {})).rejects.toMatchObject({ code: "ELOCKED" });
				await expect(withTranscriptLock(file, async () => {})).rejects.toMatchObject({
					code: "ELOCKED",
				});
			} finally {
				release();
			}
			expect(readFileSync(file)).toEqual(original);
			const id = writer.appendCustomEntry("after", {});
			expect(SessionManager.open(file).getLeafId()).toBe(id);
		};
		if (mode === "host") await withSessionStoreLocks(exercise);
		else await exercise();
	},
);

it.each([{ id: "group/subgroup" }, { timestamp: "not/a/time" }])(
	"rejects an invalid in-memory header before allocating a file: %o",
	async (invalid) => {
		const dir = makeTempDir(join(tmpdir(), "sdk-persistence-"));
		const session = SessionManager.inMemory(dir, undefined, [
			{ type: "session", id: "sdk", timestamp: new Date(0).toISOString(), cwd: dir, version: 3, ...invalid },
		]);
		await expect(session.enablePersistence()).rejects.toThrow();
		expect(session.isPersisted()).toBe(false);
		expect(session.getSessionFile()).toBeUndefined();
	},
);

it.each(["live", "closed"])("keeps the conversation written by a %s second manager on cleanup", async (state) => {
	const { owner, file } = await started();
	const writer = SessionManager.open(file);
	for (let i = 0; i < 64; i++) {
		writer.appendMessage({ role: "user", content: `turn ${i}`, timestamp: i });
		writer.appendCustomEntry("session-lifecycle", { seq: i });
		writer.appendCustomEntry("work-custody", { id: `delivery-${i}` });
	}
	writer.appendCompaction("summary", null, 2048);
	const before = readFileSync(file, "utf8");
	if (state === "closed") writer.dispose();

	const discarded = await owner.discardHeaderOnlyFile();
	if (state === "live") writer.appendCustomEntry("work-custody", { id: "next" });

	expect(readFileSync(file, "utf8").startsWith(before)).toBe(true);
	expect(discarded).toBe(false);
	const reopened = SessionManager.open(file);
	expect(reopened.getHeader()?.id).toBe(owner.getSessionId());
	expect((await reopened.getEntries()).filter((entry) => entry.type === "message")).toHaveLength(64);
});

it("does not recreate a moved transcript with a bookkeeping row or commit the failed append", async () => {
	const { owner, file } = await started();
	const first = owner.appendMessage({ role: "user", content: "saved", timestamp: 1 });
	renameSync(file, `${file}.saved`);
	expect(() => owner.appendCustomEntry("work-custody", { id: "next" })).toThrow(
		expect.objectContaining({ code: "ENOENT" }),
	);
	expect(existsSync(file)).toBe(false);
	expect(owner.getLeafId()).toBe(first);
	renameSync(`${file}.saved`, file);
	owner.appendMessage({ role: "user", content: "after restore", timestamp: 2 });
	expect((await SessionManager.open(file).getEntries()).map((entry) => entry.parentId)).toEqual([null, first]);
});

it.each(["sync", "async"])("rejects a headerless %s open once, leaving the input recoverable", async (mode) => {
	const file = join(makeTempDir(join(tmpdir(), "headerless-")), "tail.jsonl");
	const tail = JSON.stringify({ type: "custom", id: "one", parentId: null, customType: "work-custody" });
	writeFileSync(file, tail);
	const open = async () => (mode === "sync" ? SessionManager.open(file) : SessionManager.openAsync(file));
	await expect(open()).rejects.toMatchObject({ name: "SessionHeaderError", recoverable: true, sessionFile: file });
	expect(readFileSync(file, "utf8")).toBe(tail);
});

it("keeps the buffered prefix when compaction runs before the first flush", async () => {
	const dir = makeTempDir(join(tmpdir(), "buffered-transcript-"));
	const session = SessionManager.create(dir, dir);
	const original = session.appendCustomMessageEntry("note", "before the first turn", true);
	session.appendCompaction("summary", null, 12);
	await session.persistHeaderNow();
	const file = session.getSessionFile();
	if (!file) throw new Error("expected a session file");
	expect(await SessionManager.open(file).getEntry(original)).toMatchObject({ content: "before the first turn" });
});

it("keeps writing to the original session after rejecting a headerless switch", async () => {
	const { owner, file } = await started();
	const first = owner.appendMessage({ role: "user", content: "original", timestamp: 1 });
	const other = `${file}.invalid`;
	const tail = '{"type":"custom","id":"orphan","parentId":null}\n';
	writeFileSync(other, tail);

	expect(() => owner.setSessionFile(other)).toThrow(expect.objectContaining({ name: "SessionHeaderError" }));
	const next = owner.appendMessage({ role: "user", content: "after rejection", timestamp: 2 });

	expect(readFileSync(other, "utf8")).toBe(tail);
	expect((await SessionManager.open(file).getEntries()).map((entry) => entry.id)).toEqual([first, next]);
});

it("rejects a non-component session ID before switching or repairing its file", async () => {
	const { owner, file } = await started();
	const candidate = `${file}.import`;
	const input = JSON.stringify({ ...owner.getHeader(), id: "group/subgroup" });
	writeFileSync(candidate, input);
	await expect(SessionManager.openAsync(candidate)).rejects.toMatchObject({ name: "SessionHeaderError" });
	expect(() => owner.setSessionFile(candidate)).toThrow(expect.objectContaining({ name: "SessionHeaderError" }));
	expect(owner.getSessionFile()).toBe(file);
	expect(readFileSync(candidate, "utf8")).toBe(input);
});

it("retains an unchanged header while another writer still has it open", async () => {
	const { owner, file } = await started();
	const other = SessionManager.open(file);
	try {
		expect(await owner.discardHeaderOnlyFile()).toBe(false);
		other.appendMessage({ role: "user", content: "first", timestamp: 1 });
		expect(SessionManager.open(file).getHeader()?.id).toBe(owner.getSessionId());
	} finally {
		other.dispose();
	}
});

// A live on-disk writer lock has no entry in this process's manager registry.
it("leaves an independently held file in place during cleanup", async () => {
	const { owner, file } = await started();
	mkdirSync(`${file}.lock`);
	try {
		expect(await owner.discardHeaderOnlyFile()).toBe(false);
		expect(existsSync(file)).toBe(true);
	} finally {
		rmdirSync(`${file}.lock`);
	}
	expect(await owner.discardHeaderOnlyFile()).toBe(true);
});

it("serializes ordinary append and adoption across a short write", async () => {
	const { file, owner } = await started();
	const before = readFileSync(file);
	await withTranscriptLock(file, async () => {
		appendFileSync(file, '{"type":"custom","id":"one",');
		expect(() => owner.appendCustomEntry("conflict", {})).toThrow(expect.objectContaining({ code: "ELOCKED" }));
		appendFileSync(file, '"parentId":null,"customType":"first"}\n');
	});
	const release = lockTranscript(file);
	try {
		await expect(withTranscriptLock(file, async () => {})).rejects.toMatchObject({ code: "ELOCKED" });
	} finally {
		release();
	}
	const next = owner.appendCustomEntry("next", {});
	const raw = readFileSync(file);
	expect(raw.subarray(0, before.length)).toEqual(before);
	expect(
		raw
			.subarray(before.length)
			.toString()
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line).id),
	).toEqual(["one", next]);
});

it.each(["direct", "host"])("does not reclaim a paused writer's lock during repair (%s)", async (mode) => {
	const { owner, file } = await started();
	const exercise = async () => {
		await withTranscriptLock(file, async (assertHeld) => {
			appendFileSync(file, '{"type":"custom","id":"paused",');
			const before = readFileSync(file);
			// Simulate suspension past any ordinary lease without sleeping or racing a heartbeat.
			utimesSync(`${file}.lock`, new Date(0), new Date(0));
			const peer = SessionManager.open(file);
			expect(readFileSync(file)).toEqual(before);
			expect(() => peer.appendCustomEntry("contender", {})).toThrow(expect.objectContaining({ code: "ELOCKED" }));
			await assertHeld();
			appendFileSync(file, '"parentId":null,"customType":"held"}\n');
			peer.dispose();
		});
		const next = owner.appendCustomEntry("after", {});
		expect((await SessionManager.open(file).getEntries()).map((entry) => entry.id)).toEqual(["paused", next]);
	};
	if (mode === "host") await withSessionStoreLocks(exercise);
	else await exercise();
});

it("preserves a hard-linked tail through open and deferred repair until the other name is gone", async () => {
	const { file } = await started();
	const other = `${file}.peer`;
	linkSync(file, other);
	appendFileSync(other, '{"type":"custom","id":"partial",');
	const partial = readFileSync(other);
	const reader = SessionManager.open(file);
	expect(readFileSync(other)).toEqual(partial);
	expect(() => reader.appendCustomEntry("blocked", {})).toThrow(/link/i);
	expect(readFileSync(other)).toEqual(partial);
	appendFileSync(other, '"parentId":null,"customType":"peer"}\n');
	expect(SessionManager.open(file).getLeafId()).toBe("partial");
});

it("refuses an append and a first flush while another process owns the file", async () => {
	const { owner, file } = await started();
	const fresh = SessionManager.create(tmpdir(), makeTempDir(join(tmpdir(), "locked-flush-")));
	for (const manager of [owner, fresh]) {
		const path = manager.getSessionFile();
		if (!path) throw new Error("expected a session path");
		mkdirSync(`${path}.lock`);
		try {
			expect(() => manager.appendMessage({ role: "user", content: "blocked", timestamp: 1 })).toThrow(
				expect.objectContaining({ code: "ELOCKED" }),
			);
			expect(manager.getLeafId()).toBeNull();
			expect(existsSync(path)).toBe(path === file);
		} finally {
			rmdirSync(`${path}.lock`);
		}
	}
});

it("does not cut an unfinished tail held by an independent writer", async () => {
	const { owner, file } = await started();
	owner.dispose();
	appendFileSync(file, '{"type":"custom","id":"peer",');
	const partial = readFileSync(file);
	mkdirSync(`${file}.lock`);
	try {
		const reader = SessionManager.open(file);
		expect(readFileSync(file)).toEqual(partial);
		appendFileSync(file, '"parentId":null,"customType":"work-custody"}\n');
		reader.dispose();
	} finally {
		rmdirSync(`${file}.lock`);
	}
	expect(SessionManager.open(file).getLeafId()).toBe("peer");
});

it("rechecks a deferred tail before the next append and keeps a newly completed row without a newline", async () => {
	const { file } = await started();
	mkdirSync(`${file}.lock`);
	const reader = SessionManager.open(file);
	try {
		appendFileSync(file, JSON.stringify({ type: "custom", id: "peer", parentId: null, customType: "held" }));
	} finally {
		rmdirSync(`${file}.lock`);
	}
	const next = reader.appendCustomEntry("after", {});
	expect((await SessionManager.open(file).getEntries()).map((entry) => entry.id)).toEqual(["peer", next]);
});
