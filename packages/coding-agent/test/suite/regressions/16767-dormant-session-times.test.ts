import { utimes, writeFile } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import { recordHandoverParkedSession } from "../../../src/modes/rpc/host-handover-parked.ts";
import { cleanupParkHosts, parkHost, parkScratch } from "./7020-live-park-support.ts";

afterEach(cleanupParkHosts);

// oh-my-openagent#16767: a rehost is neither the session's creation nor its last write.
it("lists a dormant session with its header time and its transcript's modification time", async () => {
	const { dir, daemonDir, sessionPath } = await parkScratch();
	const durableSessionId = "16767000-0000-4000-8000-000000000001";
	const createdAt = "2026-12-05T10:00:00.000Z";
	const updatedAt = "2026-12-06T11:22:33.000Z";
	const header = { type: "session", version: 3, id: durableSessionId, timestamp: createdAt, cwd: dir };
	await writeFile(sessionPath, `${JSON.stringify(header)}\n`);
	await utimes(sessionPath, new Date(updatedAt), new Date(updatedAt));
	await recordHandoverParkedSession(daemonDir, { sessionPath, durableSessionId, retainOnDisconnect: true });
	const successor = await parkHost(dir, daemonDir);
	expect(await successor.send({ type: "list_sessions" })).toMatchObject({
		success: true,
		data: { sessions: [{ durableSessionId, dormant: true, createdAt, updatedAt }] },
	});
});
