import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { EventLoopSlicer } from "../../../src/core/event-loop-slicer.ts";
import { foldBranchAtLoad } from "../../../src/core/session-history-reduce.ts";
import { type FileEntry, SessionManager } from "../../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../../utilities.ts";

// senpi#3581: the branch fold runs only after the last line has been parsed and before the mirror is trimmed.
// A loop turn partway through it cannot be credited to the reader or to externalizing the resident window.
const ids = Array.from({ length: 2_048 }, (_, i) => `marker-${i}`);
let applied = 0;
const markers = foldBranchAtLoad<string[], string>({
	initial: () => [],
	project: (entry) => (entry.type === "custom" && entry.customType === "3581-marker" ? entry.id : undefined),
	apply: (path, id) => {
		path.push(id);
		applied = path.length;
		return path;
	},
});

class BranchSlicer extends EventLoopSlicer {
	readonly progress = new Set<number>();
	private readonly interrupt: boolean;
	constructor(interrupt = false) {
		let clock = 0;
		super({ clock: () => clock++, budgetMs: 32 });
		this.interrupt = interrupt;
	}
	override async yield(): Promise<void> {
		await super.yield();
		if (applied === 0 || applied === ids.length) return;
		if (this.interrupt) throw new Error("interrupted during branch replay");
		this.progress.add(applied);
	}
}

let dir: string;
let file: string;
beforeEach(() => {
	applied = 0;
	dir = mkdtempSync(join(tmpdir(), "senpi-3581-"));
	file = join(dir, "compacted.jsonl");
	const timestamp = "2026-10-17T00:00:00.000Z";
	const records: FileEntry[] = [
		{ type: "session", version: 3, id: "issue-3581", cwd: dir, timestamp },
		{ type: "message", id: "early", parentId: null, message: assistantMsg("earlier"), timestamp },
		{ type: "custom", id: "sibling", parentId: "early", customType: "3581-marker", timestamp },
		{ type: "label", id: "label", parentId: "sibling", targetId: "early", label: "bookmark", timestamp },
		{ type: "session_info", id: "name", parentId: "label", name: "reopened", timestamp },
	];
	let parentId = "early";
	for (const id of ids) {
		records.push({ type: "custom", id, parentId, customType: "3581-marker", timestamp });
		parentId = id;
	}
	records.push(
		{ type: "message", id: "kept", parentId, message: userMsg("continue"), timestamp },
		{
			type: "compaction",
			id: "cut",
			parentId: "kept",
			summary: "history",
			firstKeptEntryId: "kept",
			tokensBefore: 900,
			timestamp,
		},
		{ type: "message", id: "tip", parentId: "cut", message: assistantMsg("later"), timestamp },
	);
	writeFileSync(file, records.map((entry) => JSON.stringify(entry) + "\n").join(""));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("the original branch yields during replay and the resident window keeps session-wide metadata", async () => {
	const slicer = new BranchSlicer();
	const opened = await SessionManager.openAsync(file, dir, undefined, undefined, slicer);
	try {
		expect(slicer.progress.size).toBeGreaterThan(1);
		expect(opened.holdsMaterializedHistory()).toBe(false);
		expect(await opened.reduceHistory(markers, { branch: "tip" })).toEqual(ids);
		expect(opened.getLabel("early")).toBe("bookmark");
		expect(opened.getSessionName()).toBe("reopened");
		expect(opened.getUsageTotals()).toMatchObject({ input: 2, output: 2 });
		expect(opened.getEntryCount()).toBe(ids.length + 7);
		const branch = await opened.getBranch();
		expect(branch.map((entry) => entry.id)).toEqual(["label", "name", ids.at(-1), "kept", "cut", "tip"]);
		const sync = SessionManager.open(file, dir);
		try {
			expect(await sync.getBranch()).toEqual(branch);
			expect(await sync.buildSessionContext()).toEqual(await opened.buildSessionContext());
			expect(await sync.getEntries()).toEqual(await opened.getEntries());
		} finally {
			sync.dispose();
		}
	} finally {
		opened.dispose();
	}
});

test("an interrupted trim leaves the complete original branch available to a fresh open", async () => {
	const before = readFileSync(file);
	const interrupted = SessionManager.openAsync(file, dir, undefined, undefined, new BranchSlicer(true));
	await expect(interrupted.then((manager) => manager.dispose())).rejects.toThrow("interrupted during branch replay");
	expect(readFileSync(file)).toEqual(before);
	const reopened = await SessionManager.openAsync(file, dir);
	try {
		expect(await reopened.reduceHistory(markers, { branch: "tip" })).toEqual(ids);
		expect(await reopened.getEntry("sibling")).toMatchObject({ parentId: "early" });
	} finally {
		reopened.dispose();
	}
});

test("a window with an outside parent falls back before interpreting opaque prefix markers", async () => {
	const timestamp = "2026-10-17T00:00:00.000Z";
	const entries = [
		{ type: "session", version: 2, id: "invalid-window", cwd: dir, timestamp },
		{ type: "message", id: "base", parentId: null, message: assistantMsg("start"), timestamp },
		{ type: "custom", id: "bad", parentId: "base", customType: { toString: 0 }, timestamp },
		{ type: "message", id: "kept", parentId: "bad", message: userMsg("continue"), timestamp },
		{ type: "message", id: "other", parentId: "base", message: userMsg("sibling"), timestamp },
		{
			type: "compaction",
			id: "cut",
			parentId: "kept",
			summary: "history",
			firstKeptEntryId: "kept",
			tokensBefore: 900,
			timestamp,
		},
	];
	writeFileSync(file, entries.map((entry) => JSON.stringify(entry) + "\n").join(""));
	const opened = await SessionManager.openAsync(file, dir);
	try {
		expect(await opened.getEntries()).toEqual(entries.slice(1));
		expect((await opened.getBranch()).map((entry) => entry.id)).toEqual(["base", "bad", "kept", "cut"]);
	} finally {
		opened.dispose();
	}
});

test("labels can still target trimmed ids across multiple sort runs and a partial final run", async () => {
	const timestamp = "2026-10-17T00:00:00.000Z";
	const entries: FileEntry[] = [
		{ type: "session", version: 3, id: "many-ids", cwd: dir, timestamp },
		{ type: "message", id: "base", parentId: null, message: assistantMsg("start"), timestamp },
	];
	let parentId = "base";
	for (let i = 0; i < 32_772; i++) {
		const id = `old-${i}`;
		entries.push({ type: "custom", id, parentId, customType: "state", timestamp });
		parentId = id;
	}
	entries.push(
		{ type: "message", id: "kept", parentId, message: userMsg("continue"), timestamp },
		{
			type: "compaction",
			id: "cut",
			parentId: "kept",
			summary: "history",
			firstKeptEntryId: "kept",
			tokensBefore: 900,
			timestamp,
		},
	);
	writeFileSync(file, entries.map((entry) => JSON.stringify(entry) + "\n").join(""));
	const opened = await SessionManager.openAsync(file, dir);
	try {
		expect((await opened.getBranch()).map((entry) => entry.id)).toEqual(["old-32771", "kept", "cut"]);
		for (const id of ["base", "old-16382", "old-16383", "old-32766", "old-32767", "old-32770"]) {
			opened.appendLabelChange(id, "found");
			expect(opened.getLabel(id)).toBe("found");
		}
		expect(() => opened.appendLabelChange("old-32772", "invalid")).toThrow("Entry old-32772 not found");
	} finally {
		opened.dispose();
	}
});
