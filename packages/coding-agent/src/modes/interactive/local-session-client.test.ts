import { describe, expect, it } from "vitest";
import { createHarness } from "../../../test/suite/harness.ts";
import { LocalSessionClient } from "./local-session-client.ts";

describe("LocalSessionClient (#9993)", () => {
	it("drops events covered by the snapshot and delivers subsequent changes before command completion", async () => {
		const { session } = await createHarness();
		session.setSessionName("seed");
		const client = new LocalSessionClient({ session });
		const seen: string[] = [];
		const ready = client.attach((record) => {
			if (record.type === "session_info_changed") seen.push(`event:${record.name}`);
		});
		session.setSessionName("covered");
		seen.push(`snapshot:${(await ready).state.sessionName}`);
		await client.call("set_session_name", { name: "live" });
		seen.push("ack");
		expect(seen).toEqual(["snapshot:covered", "event:live", "ack"]);
	});

	it("keeps the stop receipt queryable and rejects a conflicting interrupt effect", async () => {
		const { session } = await createHarness();
		const client = new LocalSessionClient({ session });
		await client.attach(() => {});
		await client.abort({ id: "halt", intent: "stop" });
		expect(await client.call("get_effect_status", { effectId: "halt" })).toMatchObject({
			found: true,
			effect: { kind: "abort", state: "done", disposition: "no_active_turn" },
		});
		await expect(client.call("abort", { intent: "abort", effectId: "halt", awaitIdle: true })).rejects.toMatchObject({
			code: "refused",
		});
	});

	it("disposes the owned session exactly once and refuses commands after leaving", async () => {
		const { session } = await createHarness();
		const client = new LocalSessionClient({ session });
		const events: string[] = [];
		session.onDispose(() => events.push("disposed"));
		client.link.subscribe((state) => events.push(state));
		await client.attach(() => {});
		expect(await client.leave()).toBe("session_ended");
		await client.leave();
		expect(events).toEqual(["closed", "disposed"]);
		await expect(client.call("get_state", {})).rejects.toMatchObject({ code: "link_closed" });
	});
});
