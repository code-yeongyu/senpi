/**
 * senpi#9943: a holder record removed between the identity probe and its read must not surface as a
 * holder without host_instance (which the successor would take for a standalone terminal). A record
 * moved aside by a take-over or changing on every read is still a live holder.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDefaultSessionDir } from "../../../src/core/session-manager.ts";
import { askedRecord, liveHolders } from "../../../src/core/session-holder-records.ts";
import { type SessionHolder, SessionHeldError } from "../../../src/core/session-hold-errors.ts";
import { holdSessionFile } from "../../../src/core/session-holders.ts";
import { underMoveLock } from "../../../src/core/session-move-lock.ts";
import { encodedSessionId } from "../../../src/core/session-sidecar-store.ts";
import { cleanupIssue2184, isolateAgentDir, SESSION_ID, tempDir, writeSession } from "./issue-2184-support.ts";

beforeEach(isolateAgentDir);
afterEach(cleanupIssue2184);

async function holdingSetup() {
	const root = tempDir("senpi-9943-holder-");
	const cwd = join(root, "repo");
	mkdirSync(cwd, { recursive: true });
	const sessionPath = writeSession(getDefaultSessionDir(cwd), cwd);
	const hold = await holdSessionFile(sessionPath, SESSION_ID, {
		cwd,
		expectExisting: true,
		holderEndpoint: { host_instance: "host-before" },
	});
	const dir = join(dirname(sessionPath), "session-holders", encodedSessionId(SESSION_ID));
	const record = join(dir, `${process.pid}.json`);
	return { sessionPath, hold, dir, record };
}

function pidsOf(holders: readonly SessionHolder[]): number[] {
	return holders.map((holder) => holder.pid);
}

describe("senpi#9943 live holder records", () => {
	it("still reports a holder whose record moved aside to .asked during the identity probe", async () => {
		const { hold, dir, record } = await holdingSetup();
		let moved = false;
		const holders = await liveHolders(dir, {
			isProcessAlive: (pid) => {
				if (!moved && pid === process.pid) {
					moved = true;
					renameSync(record, askedRecord(record));
				}
				return true;
			},
		});
		hold.release();
		expect(moved).toBe(true);
		expect(pidsOf(holders)).toEqual([process.pid]);
	});

	it("reports a holder with its pid when its record changes on every read attempt", async () => {
		const { hold, dir, record } = await holdingSetup();
		const original = JSON.parse(readFileSync(record, "utf8")) as Record<string, unknown>;
		let changes = 0;
		const holders = await liveHolders(dir, {
			isProcessAlive: (pid) => {
				if (pid === process.pid) {
					changes += 1;
					writeFileSync(record, JSON.stringify({ ...original, changingRead: changes }));
				}
				return true;
			},
		});
		hold.release();
		expect(changes).toBeGreaterThanOrEqual(3);
		expect(pidsOf(holders)).toEqual([process.pid]);
		expect(holders[0]?.host_instance).toBeUndefined();
		expect(holders[0]?.cwd).toBeUndefined();
	});

	it("does not report a holder whose record was released", async () => {
		const { hold, dir, record } = await holdingSetup();
		let removed = false;
		const holders = await liveHolders(dir, {
			isProcessAlive: (pid) => {
				if (!removed && pid === process.pid) {
					removed = true;
					unlinkSync(record);
				}
				return true;
			},
		});
		hold.release();
		expect(removed).toBe(true);
		expect(holders).toEqual([]);
	});

	it("refuses a session move when the holder record moved aside during the move check", async () => {
		const { sessionPath, hold, dir, record } = await holdingSetup();
		let moved = false;
		let moveCalled = false;
		const failed = await underMoveLock(
			sessionPath,
			dir,
			"move-test-identity",
			() => {
				moveCalled = true;
				return "moved";
			},
			0,
			{
				isProcessAlive: (pid) => {
					if (!moved && pid === process.pid) {
						moved = true;
						renameSync(record, askedRecord(record));
					}
					return true;
				},
			},
		).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		hold.release();
		expect(moved).toBe(true);
		expect(moveCalled).toBe(false);
		expect(failed).toBeInstanceOf(SessionHeldError);
		expect((failed as SessionHeldError).holders.map((holder) => holder.pid)).toEqual([process.pid]);
	});
});
