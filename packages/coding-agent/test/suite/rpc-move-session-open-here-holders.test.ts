/**
 * A `session_open_here` refusal names who holds the session open (senpi#8900): the asking client's own attachments
 * apart from anyone else's, so a caller can release a hold it left behind and never closes someone's live session.
 */
import { describe, expect, it } from "vitest";
import { opened } from "./rpc-inprocess-host-metrics.ts";
import { createInProcessRig } from "./rpc-inprocess-host-support.ts";
import { devices, moveAs } from "./rpc-move-session-support.ts";

describe("move_session session_open_here holders (senpi#8900)", () => {
	it("#given only the asking connection holds the session #then the refusal counts it as self", async () => {
		const { repoA, agentA, sessionPath } = await devices();
		await using a = createInProcessRig(agentA);
		opened(await a.open("conn-a", { cwd: repoA, sessionPath, retain_on_disconnect: true }), 0);

		const refused = await moveAs(a, "conn-a", { op: "export", sessionPath, moveId: "m-1", target: "device-b" });
		const hosted = a.registry.list().find((row) => row.sessionPath === sessionPath);

		expect(refused).toMatchObject({
			success: false,
			error: "session_open_here",
			errorData: { holders: { self: 1, other: 0 }, sessionId: hosted?.sessionId },
		});
	});

	it("#given another connection holds the session #then the refusal counts it as other", async () => {
		const { repoA, agentA, sessionPath } = await devices();
		await using a = createInProcessRig(agentA);
		opened(await a.open("conn-a", { cwd: repoA, sessionPath, retain_on_disconnect: true }), 0);

		const refused = await moveAs(a, "conn-b", { op: "export", sessionPath, moveId: "m-1", target: "device-b" });

		expect(refused).toMatchObject({
			success: false,
			error: "session_open_here",
			errorData: { holders: { self: 0, other: 1 } },
		});
	});
});
