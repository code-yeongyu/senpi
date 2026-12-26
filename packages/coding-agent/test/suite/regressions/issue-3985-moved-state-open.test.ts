import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SessionLineSplitter } from "../../../src/core/session-entry-file.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { MOVED_STATE_RESTORED, restoreMovedState } from "../../../src/core/session-move/extension-state.ts";
import { SESSION_MOVED_IN } from "../../../src/core/session-move/ownership.ts";
import { SessionPageReader } from "../../../src/core/session-page-reader.ts";
import { moveIn } from "../session-move-extension-state-support.ts";
import { customTypes, root, writeSession } from "../session-move-fixture.ts";

async function expectNoRestoreRead(file: string): Promise<void> {
	const session = await SessionManager.openAsync(file);
	session.dropMaterializedCaches();
	const scans = vi.spyOn(SessionLineSplitter.prototype, "finish");
	const pages = vi.spyOn(SessionPageReader.prototype, "readLines");
	const deliver = vi.fn(async () => false);
	try {
		await restoreMovedState(session, deliver);
		expect(deliver).not.toHaveBeenCalled();
		expect(scans).not.toHaveBeenCalled();
		expect(pages).not.toHaveBeenCalled();
	} finally {
		scans.mockRestore();
		pages.mockRestore();
		session.dispose();
	}
}

describe("checking for moved extension state at open (senpi#3985)", () => {
	it("does not read the transcript again before the first move", async () => {
		await expectNoRestoreRead(writeSession(join(root(), "repo")));
	});

	it("does not read a compacted session again for a neighbor's incoming state", async () => {
		const file = writeSession(join(root(), "repo"));
		const writer = SessionManager.open(file);
		const kept = writer.appendMessage({ role: "user", content: "kept", timestamp: 2 });
		writer.appendCompaction("summary", kept, 10);
		writer.dispose();
		const neighbor = join(dirname(file), ".move-state", "in", "other.move-1");
		mkdirSync(neighbor, { recursive: true });

		await expectNoRestoreRead(file);
		expect(existsSync(neighbor)).toBe(true);
	});

	it("does not rescan after restoring the payload, including when the session is reopened", async () => {
		const file = writeSession(join(root(), "repo"));
		moveIn(file, "once");
		const session = await SessionManager.openAsync(file);
		try {
			await restoreMovedState(session, async () => true);
		} finally {
			session.dispose();
		}
		expect(customTypes(file)).toEqual([SESSION_MOVED_IN, MOVED_STATE_RESTORED]);
		await expectNoRestoreRead(file);
	});

	it("checks incoming state that arrived between opening the file and binding extensions", async () => {
		const file = writeSession(join(root(), "repo"));
		const session = await SessionManager.openAsync(file);
		const delivered: string[] = [];
		try {
			moveIn(file, "late");
			await restoreMovedState(session, async ({ moveId }) => {
				delivered.push(moveId);
				return false;
			});
			expect(delivered).toEqual(["late"]);
		} finally {
			session.dispose();
		}
	});

	it("retries only the newest move even when a compaction dropped it from the resident branch", async () => {
		const file = writeSession(join(root(), "repo"));
		const older = moveIn(file, "old");
		const pending = moveIn(file, "new");
		const writer = SessionManager.open(file);
		writer.branch("u1");
		const kept = writer.appendMessage({ role: "user", content: "kept", timestamp: 2 });
		writer.appendCompaction("summary", kept, 10);
		writer.dispose();
		const seen: [string, boolean][] = [];
		for (const success of [false, true]) {
			const session = await SessionManager.openAsync(file);
			try {
				await restoreMovedState(session, async ({ moveId, redelivered }) => {
					seen.push([moveId, redelivered]);
					return success;
				});
			} finally {
				session.dispose();
			}
		}
		expect(seen).toEqual([
			["new", false],
			["new", true],
		]);
		expect(existsSync(older)).toBe(true);
		expect(existsSync(pending)).toBe(false);
		expect(customTypes(file)).toEqual([SESSION_MOVED_IN, SESSION_MOVED_IN, MOVED_STATE_RESTORED]);
	});

	it("checks a matching receipt written after the session was opened before handing out a stale copy", async () => {
		const file = writeSession(join(root(), "repo"));
		moveIn(file, "received");
		const session = await SessionManager.openAsync(file);
		const deliver = vi.fn(async () => true);
		try {
			appendFileSync(
				file,
				JSON.stringify({
					type: "custom",
					id: "late",
					parentId: "mv-in-received",
					timestamp: "2026-10-19T01:00:00.000Z",
					customType: MOVED_STATE_RESTORED,
					data: { move_id: "received" },
				}) + "\n",
			);
			await restoreMovedState(session, deliver);
			expect(deliver).not.toHaveBeenCalled();
		} finally {
			session.dispose();
		}
	});

	it("still rejects a malformed latest move even without a payload and respects an earlier receipt", async () => {
		const file = writeSession(join(root(), "repo"));
		const session = await SessionManager.openAsync(file);
		const deliver = vi.fn(async () => true);
		try {
			session.appendCustomEntry(SESSION_MOVED_IN, { move_id: "../bad" });
			await expect(restoreMovedState(session, deliver)).rejects.toThrow("not a plain id");
			session.appendCustomEntry(MOVED_STATE_RESTORED, { move_id: "../bad" });
			session.appendCustomEntry(SESSION_MOVED_IN, { move_id: "../bad" });
			await restoreMovedState(session, deliver);
			expect(deliver).not.toHaveBeenCalled();
		} finally {
			session.dispose();
		}
	});
});
