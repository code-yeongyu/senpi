import fs, { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { admitRetirement, readSessionRetirement, recordRetirement } from "../../../src/core/session-retirement.ts";

it("admits the first durable session and persists and clears its retirement on Windows", async () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	if (!platform) throw new Error("Missing process.platform");
	const agentDir = await mkdtemp(join(tmpdir(), "retirement-win-"));
	const store = join(agentDir, "retired-sessions");
	const durableSessionId = "first-open";
	const marker = join(store, `${durableSessionId}.json`);
	const open = fs.open;
	// Exercise real locks and marker I/O on POSIX too, with Windows handle restrictions.
	const handles = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof open>) => {
		const [path, flags] = args;
		if (path === agentDir || path === store) throw new Error("Cannot open a directory as a file");
		const handle = await open(...args);
		if (path === marker && flags === "r") {
			vi.spyOn(handle, "sync").mockRejectedValue(new Error("FlushFileBuffers needs write access"));
		}
		return handle;
	});
	try {
		syncBuiltinESMExports();
		Object.defineProperty(process, "platform", { value: "win32" });
		const first = await admitRetirement(agentDir, { durableSessionId });
		if (!first) throw new Error("Missing durable admission");
		await first.release();
		await recordRetirement(agentDir, durableSessionId, "requested");
		await expect(admitRetirement(agentDir, { durableSessionId })).rejects.toMatchObject({ code: "session_retired" });
		const reopened = await admitRetirement(agentDir, { durableSessionId }, true);
		if (!reopened) throw new Error("Missing explicit admission");
		try {
			await reopened.consume();
		} finally {
			await reopened.release();
		}
		expect(await readSessionRetirement(agentDir, durableSessionId)).toBeUndefined();
	} finally {
		Object.defineProperty(process, "platform", platform);
		handles.mockRestore();
		syncBuiltinESMExports();
		await rm(agentDir, { recursive: true, force: true });
	}
});
