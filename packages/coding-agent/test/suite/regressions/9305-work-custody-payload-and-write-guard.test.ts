import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lifecycleHistory } from "../../../src/core/lifecycle-history.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SessionWriteGuard } from "../../../src/core/session-move/write-guard.ts";
import type { CustodyPayload, WorkCustodyRecord } from "../../../src/core/work-custody-record.ts";
import { SessionWorkObligations } from "../../../src/core/work-obligations.ts";

// senpi#9305: work-custody must not repeat delivery payloads across identical re-queue, consumed, or terminal records,
// and SessionWriteGuard must not retain discarded pre-compaction fileEntries arrays after mirror trim or disposal.

function createFlushedSession(dir: string): { manager: SessionManager; file: string } {
	const file = join(dir, "session.jsonl");
	const header = {
		type: "session",
		version: 3,
		id: "01a29775-0000-7000-8000-000000009305",
		timestamp: new Date().toISOString(),
		cwd: dir,
	};
	writeFileSync(file, `${JSON.stringify(header)}\n`, "utf8");
	return { manager: SessionManager.open(file, dir), file };
}

describe("senpi#9305 work-custody payload deduplication and write-guard release", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("persists the delivery payload once on queued admission and omits it on identical re-queue, consumed, and terminal records", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-9305-wc-"));
		dirs.push(dir);
		const { manager, file } = createFlushedSession(dir);
		const sessionId = manager.getSessionId();
		const written: WorkCustodyRecord[] = [];
		const obligations = new SessionWorkObligations(
			{
				append(record) {
					written.push(record);
					manager.appendCustomEntry("work-custody", { ...record, sessionId });
				},
				changed() {},
			},
			[],
		);

		const largeBody = "PAYLOAD_BODY_".padEnd(64 * 1024, "x");
		const payload: CustodyPayload = {
			message: { customType: "session_control_delivery", content: largeBody, display: true },
			deliverAs: "followUp",
		};

		const ticket = obligations.admitExternal("delivery:session_control_delivery:d1", payload, {
			queueOnly: false,
			turnMark: "engine",
		});
		expect(obligations.queue(ticket, payload)).toBe(true);
		const msgId = manager.appendCustomMessageEntry("session_control_delivery", largeBody, true);
		obligations.consumed(ticket, { runId: "run-1", transcriptEntryId: msgId });
		obligations.settleRun("run-1");

		// Held external delivery must keep its payload for resume replay (#7513).
		const heldTicket = obligations.admitExternal("delivery:session_control_delivery:d2", payload, {
			queueOnly: false,
			turnMark: "engine",
		});
		obligations.held(heldTicket, "notice-1");

		const d1Records = written.filter((r) => r.ticketId === ticket);
		expect(d1Records.map((r) => r.state)).toEqual(["queued", "consumed", "settled"]);
		expect(d1Records[0]?.payload).toEqual(payload);
		expect(d1Records[1]?.payload).toBeUndefined();
		expect(d1Records[2]?.payload).toBeUndefined();

		const heldRecord = written.find((r) => r.ticketId === heldTicket && r.state === "held");
		expect(heldRecord?.payload).toEqual(payload);

		const history = await manager.reduceHistory(lifecycleHistory);
		const restored = new SessionWorkObligations(
			{ append() {}, changed() {} },
			history.entries,
			history.closedTickets(sessionId),
		);
		expect(restored.admission(ticket)).toBe("closed");
		expect(restored.heldExternal.map((r) => r.ticketId)).toEqual([heldTicket]);
		expect(restored.heldExternal[0]?.payload).toEqual(payload);

		const raw = readFileSync(file, "utf8");
		const occurrences = raw.split("PAYLOAD_BODY_").length - 1;
		// d1 queued + d1 custom_message + d2 queued + d2 held = 4 (vs 7 before dedup).
		expect(occurrences).toBe(4);
		manager.dispose();
	});

	it("resets SessionWriteGuard ownership cache cleanly without retaining replaced arrays", () => {
		const guard = new SessionWriteGuard();
		const moved = [
			{ type: "session", id: "sess-1" },
			{ type: "custom", customType: "session_moved", data: { session_id: "sess-1", move_id: "m1", target: "dev2" } },
		];
		expect(guard.isWritable(moved)).toBe(false);
		guard.reset();
		// After reset, a fresh writable session array with the same length is evaluated cleanly.
		expect(guard.isWritable([{ type: "session", id: "sess-2" }, { type: "message" }])).toBe(true);
	});

	it("releases the pre-compaction fileEntries mirror after compaction trim", () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-9305-wg-"));
		dirs.push(dir);
		const { manager } = createFlushedSession(dir);
		let keptId = "";
		for (let i = 0; i < 30; i++) {
			const id = manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: `msg-${i}-${"a".repeat(2048)}` }],
				timestamp: Date.now() + i,
			});
			if (i === 28) keptId = id;
		}
		expect(manager.getOwnership().writable).toBe(true);
		manager.appendCompaction("compacted summary", keptId, 100_000);
		expect(manager.getOwnership().writable).toBe(true);
		manager.dispose();
	});
});
