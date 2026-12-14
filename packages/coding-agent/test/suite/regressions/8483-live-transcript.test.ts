import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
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
