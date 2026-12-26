import { rename, rm, utimes, writeFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import * as holders from "../../../src/core/foreign-session-holders.ts";
import { recordRetirement } from "../../../src/core/session-retirement.ts";
import { recordHandoverParkedSession } from "../../../src/modes/rpc/host-handover-parked.ts";
import { cleanupParkHosts, parkHost, parkScratch } from "./7020-live-park-support.ts";

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupParkHosts();
});

// #8730: an unchanged listing should not reopen each transcript to recover its creation time.
it("reuses a dormant header but notices a replacement with identical size and modification time", async () => {
	const { dir, daemonDir, sessionPath } = await parkScratch();
	const id = "87300000-0000-4000-8000-000000000001";
	const before = "2026-11-02T00:00:00.000Z";
	const after = "2026-11-03T00:00:00.000Z";
	const modified = new Date("2026-11-04T00:00:00.000Z");
	async function replace(timestamp: string) {
		const next = `${sessionPath}.next`;
		await writeFile(next, JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: dir }) + "\n");
		await utimes(next, modified, modified);
		await rename(next, sessionPath);
	}
	await replace(before);
	await recordHandoverParkedSession(daemonDir, { sessionPath, durableSessionId: id, retainOnDisconnect: true });
	const host = await parkHost(dir, daemonDir);
	const read = vi.spyOn(holders, "sessionHeaderFromFile");
	const list = () => host.send({ type: "list_sessions" });
	const row = { dormant: true, createdAt: before, updatedAt: modified.toISOString() };
	const first = await list();
	expect(first).toMatchObject({ success: true, data: { sessions: [row] } });
	expect(await list()).toMatchObject({ success: true, data: { sessions: [row] } });
	expect(read).toHaveBeenCalledTimes(1);
	await replace(after);
	expect(await list()).toMatchObject({ data: { sessions: [{ ...row, createdAt: after }] } });
	expect(read).toHaveBeenCalledTimes(2);
	await rm(sessionPath);
	expect(await list()).toMatchObject({ data: { sessions: [] } });
	await replace(before);
	expect(await list()).toMatchObject({ data: { sessions: [row] } });
	await recordRetirement(dir, id, "requested");
	expect(await list()).toMatchObject({ data: { sessions: [] } });
	expect(host.registry.list()).toHaveLength(0);
});
