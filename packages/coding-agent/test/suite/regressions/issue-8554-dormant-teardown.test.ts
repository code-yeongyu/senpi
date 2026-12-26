// senpi#8554: ending a park must exclude other owners until its removal reaches disk.
import fs, { writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	readHandoverParkedSessions,
	recordHandoverParkedSession,
} from "../../../src/modes/rpc/host-handover-parked.ts";
import { createInProcessRig } from "../rpc-inprocess-host-support.ts";
import { cleanupParkHosts, parkScratch } from "./7020-live-park-support.ts";

afterEach(async () => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	await cleanupParkHosts();
});

const durableSessionId = "0197f6e4-4cf9-7f44-a2d8-f8f7f49e8554";

async function parked() {
	const { dir, daemonDir, sessionPath } = await parkScratch();
	const cwd = join(dir, "removed");
	const header = { type: "session", version: 3, id: durableSessionId, timestamp: new Date(0).toISOString(), cwd };
	await writeFile(sessionPath, JSON.stringify(header) + "\n");
	await recordHandoverParkedSession(daemonDir, { sessionPath, cwd, durableSessionId, retainOnDisconnect: true });
	const host = createInProcessRig(dir, { handoverParkedDir: daemonDir });
	const [row] = await host.list();
	expect(row).toMatchObject({ dormant: true, durableSessionId });
	if (!row) throw new Error("missing dormant session");
	return { host, dir, daemonDir, sessionPath, sessionId: row.sessionId };
}

// Hold just this park's filesystem operation. All requests still pass through the router and registry.
function holdParkIO(daemonDir: string, operation: "read" | "remove") {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const hold = async (path: unknown) => {
		if (typeof path !== "string" || dirname(path) !== join(daemonDir, "handover-parked")) return;
		entered.resolve();
		await release.promise;
	};
	if (operation === "remove") {
		const remove = fs.rm;
		vi.spyOn(fs, "rm").mockImplementation(async (path, options) => {
			await hold(path);
			return remove(path, options);
		});
	} else {
		const read = fs.readFile;
		vi.spyOn(fs, "readFile").mockImplementation((async (...args: Parameters<typeof read>) => {
			await hold(args[0]);
			return read(...args);
		}) as typeof read);
	}
	syncBuiltinESMExports();
	return { entered: entered.promise, release: release.resolve };
}

it.each(["unload", "open"] as const)("refuses a competing %s while the close is removing the park", async (action) => {
	const { host, sessionId, sessionPath, daemonDir } = await parked();
	await using _host = host;
	const gate = holdParkIO(daemonDir, "remove");
	const close = host.close("owner", sessionId);
	try {
		await gate.entered;
		// A preview takes the same claim, but cannot queue a second removal behind the first.
		const other =
			action === "unload"
				? await host.send("other", { id: "preview", type: "unload_session", sessionId, dryRun: true })
				: await host.open("other", { sessionPath });
		expect(other).toMatchObject({ success: false, error: "session_closing" });
	} finally {
		gate.release();
		expect(await close).toMatchObject({ success: true });
	}
	expect(await host.list()).toEqual([]);
});

it("keeps a dormant parent until the caller explicitly detaches its open child", async () => {
	const { host, sessionId, dir } = await parked();
	await using _host = host;
	const child = await host.send("child", {
		id: "child",
		type: "open_session",
		cwd: dir,
		context: { parent_session_id: durableSessionId },
	});
	expect(child).toMatchObject({ success: true });
	const [loaded] = host.registry.list();
	if (!loaded) throw new Error("child did not open");
	const unload = { type: "unload_session", sessionId } as const;
	expect(await host.send("owner", { ...unload, id: "refuse" })).toMatchObject({
		success: true,
		data: { outcome: "refused", reason: "children_live" },
	});
	expect(await host.send("owner", { ...unload, id: "detach", children: "detach" })).toMatchObject({
		success: true,
		data: { outcome: "unloaded", detached: [loaded.sessionId] },
	});
	expect(await host.list()).toMatchObject([{ sessionId: loaded.sessionId, status: "open" }]);
});

it("preserves the park when the host starts draining during lookup", async () => {
	const { host, daemonDir, sessionId, sessionPath } = await parked();
	await using _host = host;
	// Start the drain after lookup admitted the read, before the close can claim a disk write.
	const gate = holdParkIO(daemonDir, "read");
	const close = host.close("owner", sessionId);
	try {
		await gate.entered;
		await host.router.beginDrain();
	} finally {
		gate.release();
	}
	expect(await close).toMatchObject({ success: false, error: "host_draining" });
	expect(await readHandoverParkedSessions(daemonDir)).toMatchObject([{ sessionPath }]);
});
