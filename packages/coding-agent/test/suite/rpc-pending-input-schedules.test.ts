import { describe, expect, it } from "vitest";
import { effectHostWorld, openSession, type RawClient } from "./rpc-effect-host-support.ts";

// senpi#3549: pending input over a real host process whose answers get lost or which is killed and started again.
// Each schedule ends with how often the message stands in the transcript: once, or never after a Stop.

const MODEL = { provider: "fauxeffect", modelId: "faux-1" };
const TEXT = "waiting message";

type World = Awaited<ReturnType<typeof effectHostWorld>>;

/** Starts a turn that is held until it is aborted, so input sent now has to wait. */
async function heldTurn(client: RawClient, sessionId: string, message: string): Promise<void> {
	const started = client.wait((record) => record.type === "agent_start" && record.sessionId === sessionId);
	await client.request({ type: "prompt", sessionId, message });
	await started;
}

async function busySession(world: World) {
	const host = await world.start();
	const client = await host.connect();
	const opened = await openSession(client, { cwd: world.cwd, ...MODEL, retain_on_disconnect: true });
	await heldTurn(client, opened.sessionId, "hold");
	return { host, client, ...opened };
}

const pendingChange = (client: RawClient, sessionId: string, state: string) =>
	client.wait(
		(record) =>
			record.type === "pending_input_update" &&
			record.sessionId === sessionId &&
			JSON.stringify(record.changes).includes(`"state":"${state}"`),
	);

const steer = (sessionId: string) => ({ type: "steer", sessionId, message: TEXT, clientMessageId: "c-1" });

const snapshot = async (client: RawClient, sessionId: string) =>
	(await client.request({ type: "get_pending_inputs", sessionId, knownClientMessageIds: ["c-1"] })).data;

const timesSent = async (world: World, sessionPath: string, text = TEXT): Promise<number> =>
	(await world.readEntries(sessionPath)).filter(
		(entry) =>
			entry.type === "message" &&
			(entry.message as { role?: string }).role === "user" &&
			JSON.stringify(entry.message).includes(text),
	).length;

describe("pending input schedules over a real host (senpi#3549)", () => {
	it("holds a message once when its answer is lost and the client sends it again", async () => {
		await using world = await effectHostWorld();
		const { host, client, sessionId, sessionPath } = await busySession(world);
		const queued = pendingChange(client, sessionId, "queued");
		client.send(steer(sessionId));
		await queued;
		client.close();

		const second = await host.connect();
		const joined = await openSession(second, { sessionPath });
		const again = await second.request(steer(joined.sessionId));

		expect(joined.sessionId).toBe(sessionId);
		expect(again).toMatchObject({ success: true });
		const { inputs } = (await snapshot(second, sessionId)) as { inputs: unknown[] };
		expect(inputs).toHaveLength(1);
		expect(inputs).toMatchObject([{ clientMessageId: "c-1", state: "queued", text: TEXT }]);
		await host.stop();
	});

	it("answers a repeated Stop from its record, and keeps a message sent after the first one", async () => {
		await using world = await effectHostWorld();
		const { host, client, sessionId, sessionPath } = await busySession(world);
		await client.request(steer(sessionId));
		const stop = { type: "abort", sessionId, clearQueue: true, effectId: "stop-1" };
		const removed = pendingChange(client, sessionId, "removed");
		const idle = client.wait((record) => record.type === "agent_idle" && record.sessionId === sessionId);
		client.send(stop);
		await Promise.all([removed, idle]);
		client.close();

		const second = await host.connect();
		await openSession(second, { sessionPath });
		await heldTurn(second, sessionId, "next turn");
		await second.request({ type: "steer", sessionId, message: "sent later", clientMessageId: "c-2" });
		const repeated = await second.request(stop);

		expect(repeated).toMatchObject({ success: true, data: { replayed: true } });
		expect(await snapshot(second, sessionId)).toMatchObject({
			inputs: [{ clientMessageId: "c-2", state: "queued" }],
			outcomes: [{ clientMessageId: "c-1", projection: { state: "removed" } }],
		});
		await host.stop();
		expect(await timesSent(world, sessionPath)).toBe(0);
	});

	it("sends only the edited text after the host was killed before the edit was answered", async () => {
		await using world = await effectHostWorld();
		const first = await busySession(world);
		await first.client.request(steer(first.sessionId));
		const ordered = (await first.client.request({ type: "get_state", sessionId: first.sessionId })).data?.ordered;
		const [{ queuedId }] = ordered as [{ queuedId: string }];
		const edited = pendingChange(first.client, first.sessionId, "edited");
		first.client.send({
			type: "edit_queued_message",
			sessionId: first.sessionId,
			queuedId,
			text: "better text",
			expectedRevision: 1,
			effectId: "edit-1",
		});
		await edited;
		await first.host.kill();

		const host = await world.start();
		const client = await host.connect();
		const { sessionId } = await openSession(client, { sessionPath: first.sessionPath });
		expect(await snapshot(client, sessionId)).toMatchObject({
			inputs: [{ clientMessageId: "c-1", text: "better text" }],
		});
		const delivered = pendingChange(client, sessionId, "delivered");
		await heldTurn(client, sessionId, "go on");
		await delivered;
		await host.stop();

		expect(await timesSent(world, first.sessionPath)).toBe(0);
		expect(await timesSent(world, first.sessionPath, "better text")).toBe(1);
	});

	it("sends a waiting message once after the host was killed, also when the client repeats it", async () => {
		await using world = await effectHostWorld();
		const first = await busySession(world);
		await first.client.request(steer(first.sessionId));
		await first.host.kill();

		const host = await world.start();
		const client = await host.connect();
		const { sessionId } = await openSession(client, { sessionPath: first.sessionPath });
		expect(await snapshot(client, sessionId)).toMatchObject({
			inputs: [{ clientMessageId: "c-1", state: "queued" }],
		});
		await client.request(steer(sessionId));
		const delivered = pendingChange(client, sessionId, "delivered");
		await heldTurn(client, sessionId, "go on");
		await delivered;

		expect(await snapshot(client, sessionId)).toMatchObject({
			inputs: [],
			outcomes: [{ clientMessageId: "c-1", status: "admitted", projection: { state: "delivered" } }],
		});
		await host.stop();
		expect(await timesSent(world, first.sessionPath)).toBe(1);
	});

	it("never sends a message a Stop withdrew, across a kill and a repeat of the same message", async () => {
		await using world = await effectHostWorld();
		const first = await busySession(world);
		await first.client.request(steer(first.sessionId));
		const stopped = await first.client.request({
			type: "abort",
			sessionId: first.sessionId,
			clearQueue: true,
			effectId: "stop-1",
		});
		expect(stopped).toMatchObject({ success: true });
		await first.host.kill();

		const host = await world.start();
		const client = await host.connect();
		const { sessionId } = await openSession(client, { sessionPath: first.sessionPath });
		await client.request(steer(sessionId));
		expect(await snapshot(client, sessionId)).toMatchObject({
			inputs: [],
			outcomes: [{ clientMessageId: "c-1", status: "admitted", projection: { state: "removed" } }],
		});
		await heldTurn(client, sessionId, "go on");
		await host.stop();
		expect(await timesSent(world, first.sessionPath)).toBe(0);
	});
});
