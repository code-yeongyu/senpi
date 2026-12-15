import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { opened } from "../rpc-inprocess-host-metrics.ts";
import { createInProcessRig } from "../rpc-inprocess-host-support.ts";

// #8650: an empty session list alone does not prove the long-lived writer released its records.
it("returns writer state to baseline after 30 explicit RPC closes on one host", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rpc-close-retention-"));
	try {
		await using host = createInProcessRig(dir);
		const { writer } = host;
		const retained = () => ({
			terminals: writer.status["terminals"].size,
			lastChanges: writer.status["lastChanges"].size,
			lastViews: writer.status["lastViews"].size,
			sealed: writer["sealedSessions"].size,
		});
		const baseline = retained();
		const handles = new Set<string>();
		for (let i = 0; i < 30; i++) {
			const { sessionId } = opened(await host.open("client", { cwd: dir }), i);
			handles.add(sessionId);
			expect(await host.close("client", sessionId)).toMatchObject({ success: true, sessionId });
		}
		expect(handles.size).toBe(30);
		expect(await host.list()).toEqual([]);
		expect(retained()).toEqual(baseline);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("keeps the surviving attachment's status until the last owner disconnects", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rpc-shared-close-"));
	try {
		await using host = createInProcessRig(dir);
		const sessionPath = join(dir, "shared.jsonl");
		const { sessionId } = opened(await host.open("first", { cwd: dir, sessionPath }), 0);
		expect(opened(await host.open("second", { cwd: dir, sessionPath }), 1).sessionId).toBe(sessionId);
		expect(await host.close("first", sessionId)).toMatchObject({ success: true });
		expect(host.writer.status["lastChanges"].get(sessionId)?.cause).toBe("detach");
		expect(await host.list()).toMatchObject([{ sessionId, attachments: 1 }]);
		await host.drop("second");
		expect(await host.list()).toEqual([]);
		expect(host.writer.status["lastChanges"].has(sessionId)).toBe(false);
		expect(host.writer.status["lastViews"].has(sessionId)).toBe(false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
