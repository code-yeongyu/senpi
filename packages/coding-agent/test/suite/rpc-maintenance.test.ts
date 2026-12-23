import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { opened } from "./rpc-inprocess-host-metrics.ts";
import { createInProcessRig } from "./rpc-inprocess-host-support.ts";

// senpi#8726. Neither maintenance timer needs a public session listing.
it("checks activity and holds a draining turn without building public session listings", async () => {
	const dir = await mkdtemp(join(tmpdir(), "rpc-maintenance-"));
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	try {
		let now = 0;
		await using rig = createInProcessRig(dir, { now: () => now, idleEvictionMs: 1000 });
		const file = join(dir, "busy.jsonl");
		const { sessionId } = opened(await rig.open("client", { cwd: dir, sessionPath: file }), 0);
		const turn = rig.turns.get(file);
		if (!turn) throw new Error("missing turn");
		turn.start();
		const list = vi.spyOn(rig.registry, "list");
		now = 2000;
		await rig.router.sweepIdleSessions();
		expect(rig.registry.peek(sessionId)?.lastCommandAt).toBe(now);
		expect(list).not.toHaveBeenCalled();
		await rig.router.beginDrain();
		expect(turn.automaticTurnHolds).toBe(1);
		expect(rig.registry.peek(sessionId)?.state).toBe("open");
		expect(list).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
		await rm(dir, { recursive: true, force: true });
	}
});
