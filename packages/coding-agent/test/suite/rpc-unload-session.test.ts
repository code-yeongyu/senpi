import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { effectHostWorld, effectOf, openSession, rawClient, settledTurn } from "./rpc-effect-host-support.ts";

// senpi#3225: unload_session frees a loaded session, parks it with a reason, and open_session reopens it.

const MODEL = { provider: "fauxeffect", modelId: "faux-1" };

// The extension and listener are identical across cases. Every case uses its own working
// directory, fresh socket(s) and a new session, including when it later reopens by path.
let world: Awaited<ReturnType<typeof effectHostWorld>> | undefined;
let host: Awaited<ReturnType<NonNullable<typeof world>["start"]>> | undefined;

async function fixture() {
	world ??= await effectHostWorld();
	host ??= await world.start();
	const { socketPath } = host;
	const cwd = await mkdtemp(join(world.cwd, "case-"));
	async function connect() {
		const client = await rawClient(socketPath);
		onTestFinished(() => client.close());
		return client;
	}
	return { cwd, connect, readEntries: world.readEntries };
}

afterAll(async () => {
	try {
		await host?.stop();
	} finally {
		await world?.[Symbol.asyncDispose]();
	}
});

describe("unload_session", () => {
	it("unloads an idle session: parked with reason unloaded, gone from the listing, reopened by path with its transcript", async () => {
		const { cwd, connect, readEntries } = await fixture();
		const client = await connect();
		const opened = await openSession(client, { cwd, ...MODEL });
		await settledTurn(client, opened.sessionId);
		const parked = client.wait((record) => record.type === "session_parked" && record.sessionId === opened.sessionId);

		const unloaded = await client.request({ type: "unload_session", sessionId: opened.sessionId, effectId: "u1" });

		expect(unloaded).toMatchObject({
			success: true,
			data: { outcome: "unloaded", sessionPath: opened.sessionPath, effectId: "u1", state: "done" },
		});
		expect(await parked).toMatchObject({ sessionPath: opened.sessionPath, reason: "unloaded" });
		const listed = await client.request({ type: "list_sessions" });
		expect(((listed.data?.sessions ?? []) as { sessionId: string }[]).map((row) => row.sessionId)).not.toContain(
			opened.sessionId,
		);
		const reopened = await openSession(client, { sessionPath: opened.sessionPath });
		const state = await client.request({ type: "get_state", sessionId: reopened.sessionId });
		expect(state.success).toBe(true);
		expect(JSON.stringify(await readEntries(opened.sessionPath))).toContain("warm up");
		expect(await client.request({ type: "close_session", sessionId: reopened.sessionId })).toMatchObject({
			success: true,
		});
	}, 240_000);

	it("refuses a running turn with a reason and an action, then unloads it with interrupt", async () => {
		const { cwd, connect } = await fixture();
		const client = await connect();
		const opened = await openSession(client, { cwd, ...MODEL });
		const started = client.wait((record) => record.type === "agent_start" && record.sessionId === opened.sessionId);
		await client.request({ type: "prompt", sessionId: opened.sessionId, message: "keep running" });
		await started;

		const refused = await client.request({ type: "unload_session", sessionId: opened.sessionId });
		const interrupted = await client.request({
			type: "unload_session",
			sessionId: opened.sessionId,
			interrupt: true,
		});

		expect(refused).toMatchObject({ success: true, data: { outcome: "refused", reason: "turn_active" } });
		expect(String(refused.data?.action)).toContain("interrupt");
		expect(interrupted).toMatchObject({ success: true, data: { outcome: "unloaded" } });
	}, 240_000);

	it("keeps a queued id-less steer through the unload and restores it on the reopen", async () => {
		const { cwd, connect } = await fixture();
		const client = await connect();
		const opened = await openSession(client, { cwd, ...MODEL });
		await client.request({ type: "steer", sessionId: opened.sessionId, message: "still owed" });

		const unloaded = await client.request({ type: "unload_session", sessionId: opened.sessionId });
		const reopened = await openSession(client, { sessionPath: opened.sessionPath });
		const state = await client.request({ type: "get_state", sessionId: reopened.sessionId });

		expect(unloaded).toMatchObject({ data: { outcome: "unloaded" } });
		expect(((state.data?.ordered ?? []) as { text: string }[]).map((input) => input.text)).toEqual(["still owed"]);
		expect(await client.request({ type: "close_session", sessionId: reopened.sessionId })).toMatchObject({
			success: true,
		});
	}, 240_000);

	it("with clearQueue: true restores nothing on the reopen and closes each cleared input as cleared (senpi#3412)", async () => {
		const { cwd, connect } = await fixture();
		const client = await connect();
		const opened = await openSession(client, { cwd, ...MODEL });
		const queued = await client.request({
			type: "steer",
			sessionId: opened.sessionId,
			message: "with an id",
			clientMessageId: "c1",
		});
		await client.request({ type: "steer", sessionId: opened.sessionId, message: "without an id" });
		expect(queued).toMatchObject({ success: true, data: { admission: { state: "queued" } } });

		const unloaded = await client.request({ type: "unload_session", sessionId: opened.sessionId, clearQueue: true });
		const reopened = await openSession(client, { sessionPath: opened.sessionPath });
		const state = await client.request({ type: "get_state", sessionId: reopened.sessionId });
		const status = await client.request({
			type: "get_effect_status",
			effectId: "c1",
			sessionPath: opened.sessionPath,
		});

		expect(unloaded).toMatchObject({ data: { outcome: "unloaded" } });
		expect(state.data?.ordered ?? []).toEqual([]);
		expect(effectOf(status)).toMatchObject({
			kind: "input",
			state: "failed",
			outcome: { kind: "cleared", action: expect.any(String) },
		});
		expect(await client.request({ type: "close_session", sessionId: reopened.sessionId })).toMatchObject({
			success: true,
		});
	}, 240_000);

	it("clear_queue closes a queued input as cleared, not completed (senpi#3412)", async () => {
		const { cwd, connect } = await fixture();
		const client = await connect();
		const opened = await openSession(client, { cwd, ...MODEL });
		await client.request({
			type: "steer",
			sessionId: opened.sessionId,
			message: "never sent",
			clientMessageId: "q1",
		});

		const cleared = await client.request({ type: "clear_queue", sessionId: opened.sessionId });
		const status = await client.request({
			type: "get_effect_status",
			effectId: "q1",
			sessionPath: opened.sessionPath,
		});

		expect(cleared).toMatchObject({ success: true });
		expect(effectOf(status)).toMatchObject({
			kind: "input",
			state: "failed",
			outcome: { kind: "cleared", action: expect.any(String) },
		});
		expect(await client.request({ type: "close_session", sessionId: opened.sessionId })).toMatchObject({
			success: true,
		});
	}, 240_000);

	it("refuses while a child session it started is open here, and leaves the child running with children: detach", async () => {
		const { cwd, connect } = await fixture();
		const client = await connect();
		const parent = await openSession(client, { cwd, ...MODEL });
		const parentState = await client.request({ type: "get_state", sessionId: parent.sessionId });
		const child = await openSession(client, {
			cwd,
			...MODEL,
			kind: "worker",
			context: { parent_session_id: String(parentState.data?.sessionId) },
		});

		const refused = await client.request({ type: "unload_session", sessionId: parent.sessionId });
		const detached = await client.request({
			type: "unload_session",
			sessionId: parent.sessionId,
			children: "detach",
		});
		const listed = await client.request({ type: "list_sessions", include_workers: true });

		expect(refused).toMatchObject({ data: { outcome: "refused", reason: "children_live" } });
		expect(String(refused.data?.action)).toContain("detach");
		expect(detached).toMatchObject({ data: { outcome: "unloaded" } });
		const rows = ((listed.data?.sessions ?? []) as { sessionId: string }[]).map((row) => row.sessionId);
		expect(rows).toContain(child.sessionId);
		expect(rows).not.toContain(parent.sessionId);
		expect(await client.request({ type: "close_session", sessionId: child.sessionId })).toMatchObject({
			success: true,
		});
	}, 240_000);

	it("refuses while extension work is live, even with interrupt, and unloads it only with force", async () => {
		const { cwd, connect } = await fixture();
		const client = await connect();
		const opened = await openSession(client, { cwd, ...MODEL });
		await client.request({ type: "prompt", sessionId: opened.sessionId, message: "/busyext" });

		const refused = await client.request({ type: "unload_session", sessionId: opened.sessionId, interrupt: true });
		const forced = await client.request({ type: "unload_session", sessionId: opened.sessionId, force: true });

		expect(refused).toMatchObject({ data: { outcome: "refused", reason: "extension_work" } });
		expect(String(refused.data?.detail)).toContain("test-background-job");
		expect(String(refused.data?.action)).toContain("force");
		expect(forced).toMatchObject({ data: { outcome: "unloaded" } });
	}, 240_000);

	it("dry run: answers what the unload would do now and changes nothing (senpi#6443)", async () => {
		const { cwd, connect } = await fixture();
		const owner = await connect();
		const other = await connect();
		const opened = await openSession(owner, { cwd, ...MODEL });
		await settledTurn(owner, opened.sessionId);
		await openSession(other, { sessionPath: opened.sessionPath });

		const dry = await owner.request({ type: "unload_session", sessionId: opened.sessionId, dryRun: true });
		const real = await owner.request({ type: "unload_session", sessionId: opened.sessionId });

		expect(dry).toMatchObject({
			success: true,
			data: {
				dry_run: true,
				outcome: "refused",
				reason: "attached",
				blockers: [expect.objectContaining({ reason: "attached" })],
				interruptible: [],
			},
		});
		// The dry run answers what the real call then refuses with: a pre-check cannot disagree with the refusal.
		expect(real).toMatchObject({ data: { outcome: "refused", reason: dry.data?.reason, detail: dry.data?.detail } });
		const listed = await owner.request({ type: "list_sessions" });
		expect(((listed.data?.sessions ?? []) as { sessionId: string }[]).map((row) => row.sessionId)).toContain(
			opened.sessionId,
		);
		expect(await other.request({ type: "close_session", sessionId: opened.sessionId })).toMatchObject({
			success: true,
		});
		expect(await owner.request({ type: "close_session", sessionId: opened.sessionId })).toMatchObject({
			success: true,
		});
	});

	it("dry run: with interrupt names the running turn as interruptible, answers ready, and the turn keeps running (senpi#6443)", async () => {
		const { cwd, connect } = await fixture();
		const client = await connect();
		const opened = await openSession(client, { cwd, ...MODEL });
		const started = client.wait((record) => record.type === "agent_start" && record.sessionId === opened.sessionId);
		await client.request({ type: "prompt", sessionId: opened.sessionId, message: "keep running" });
		await started;

		const plain = await client.request({ type: "unload_session", sessionId: opened.sessionId, dryRun: true });
		const withInterrupt = await client.request({
			type: "unload_session",
			sessionId: opened.sessionId,
			dryRun: true,
			interrupt: true,
		});
		const state = await client.request({ type: "get_state", sessionId: opened.sessionId });

		expect(plain).toMatchObject({
			data: { dry_run: true, outcome: "refused", reason: "turn_active", interruptible: [] },
		});
		expect(withInterrupt).toMatchObject({
			data: {
				dry_run: true,
				outcome: "ready",
				blockers: [],
				interruptible: [expect.objectContaining({ reason: "turn_active" })],
			},
		});
		expect(state.data?.isStreaming).toBe(true);
		expect(await client.request({ type: "close_session", sessionId: opened.sessionId })).toMatchObject({
			success: true,
		});
	});

	it("dry run: a standing blocker names nothing interruptible, as the real call interrupts nothing (senpi#6443)", async () => {
		const { cwd, connect } = await fixture();
		const owner = await connect();
		const other = await connect();
		const opened = await openSession(owner, { cwd, ...MODEL });
		await openSession(other, { sessionPath: opened.sessionPath });
		const started = owner.wait((record) => record.type === "agent_start" && record.sessionId === opened.sessionId);
		await owner.request({ type: "prompt", sessionId: opened.sessionId, message: "keep running" });
		await started;

		const dry = await owner.request({
			type: "unload_session",
			sessionId: opened.sessionId,
			dryRun: true,
			interrupt: true,
		});
		const real = await owner.request({ type: "unload_session", sessionId: opened.sessionId, interrupt: true });
		const state = await owner.request({ type: "get_state", sessionId: opened.sessionId });

		expect(dry).toMatchObject({
			data: { dry_run: true, outcome: "refused", reason: "attached", interruptible: [] },
		});
		expect(real).toMatchObject({ data: { outcome: "refused", reason: "attached" } });
		// The refused real call left the turn running, as the empty `interruptible` said it would.
		expect(state.data?.isStreaming).toBe(true);
		expect(await other.request({ type: "close_session", sessionId: opened.sessionId })).toMatchObject({
			success: true,
		});
		expect(await owner.request({ type: "close_session", sessionId: opened.sessionId })).toMatchObject({
			success: true,
		});
	});

	it("dry run: records no effect, so the same effectId still drives the real unload (senpi#6443)", async () => {
		const { cwd, connect } = await fixture();
		const client = await connect();
		const opened = await openSession(client, { cwd, ...MODEL });
		await settledTurn(client, opened.sessionId);

		const dry = await client.request({
			type: "unload_session",
			sessionId: opened.sessionId,
			dryRun: true,
			effectId: "d1",
		});
		const real = await client.request({ type: "unload_session", sessionId: opened.sessionId, effectId: "d1" });

		expect(dry).toMatchObject({ data: { dry_run: true, outcome: "ready" } });
		expect(dry.data).not.toHaveProperty("effect");
		expect(real).toMatchObject({ data: { outcome: "unloaded", effectId: "d1", state: "done" } });
	});

	it("refuses while another client is attached, and unloads with force, parking it for that client too", async () => {
		const { cwd, connect } = await fixture();
		const owner = await connect();
		const other = await connect();
		const opened = await openSession(owner, { cwd, ...MODEL });
		await openSession(other, { sessionPath: opened.sessionPath });
		const otherParked = other.wait((record) => record.type === "session_parked");

		const refused = await owner.request({ type: "unload_session", sessionId: opened.sessionId });
		const forced = await owner.request({ type: "unload_session", sessionId: opened.sessionId, force: true });

		expect(refused).toMatchObject({ data: { outcome: "refused", reason: "attached" } });
		expect(forced).toMatchObject({ data: { outcome: "unloaded" } });
		expect(await otherParked).toMatchObject({ reason: "unloaded" });
	}, 240_000);
});
