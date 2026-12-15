import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { opened } from "../rpc-inprocess-host-metrics.ts";
import { createInProcessRig } from "../rpc-inprocess-host-support.ts";

// senpi#8634: retirement can interrupt a handoff after its binding left but before closeMarked finished.
it("delivers the claimed handoff park before retirement closes the connection", async () => {
	const dir = await mkdtemp(join(tmpdir(), "retire-park-"));
	try {
		const parked = Promise.withResolvers<void>();
		await using rig = createInProcessRig(dir, { onHandoffParked: async () => parked.resolve() });
		const { sessionId } = opened(await rig.open("peer", { cwd: dir, sessionPath: join(dir, "s.jsonl") }), 0);
		const closing = rig.teardown.hold();
		await rig.router.beginDrain();
		await closing;

		// The socket host flushes and detaches immediately after router disposal.
		const retirement = rig.router.dispose().then(async () => {
			await rig.writer.flushConnection("peer");
			rig.writer.unregisterConnection("peer");
		});
		setImmediate(() => rig.teardown.release());
		await Promise.all([retirement, parked.promise]);
		expect(rig.recordsFor("peer").filter((record) => record.type === "session_closed")).toMatchObject([
			{ sessionId, reason: "handoff_parked" },
		]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
