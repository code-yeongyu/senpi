import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { runWithProviderScope } from "@earendil-works/pi-ai/node/provider-scope";
import { expect, it } from "vitest";
import { attestSessionSpawn } from "../../../src/core/session-spawn-attestation.ts";
import { attachmentRig } from "../rpc-attachment-support.ts";
import { opened } from "../rpc-inprocess-host-metrics.ts";
import { dataOf, statusHost } from "../rpc-session-status-support.ts";

type Rig = Awaited<ReturnType<typeof attachmentRig>>;

function inventory(rig: Rig, owner: string, sessionId: string, watch?: boolean) {
	return rig.send(owner, { id: `spawns-${owner}-${sessionId}`, type: "list_session_spawns", sessionId, watch });
}

// Exercise the real attestation boundary with a child whose stdin and exit this fixture owns.
// No host-wide process lookup or signal: closing the pipe ends only this child.
function launch(rig: Rig, sessionId: string) {
	const entry = rig.registry.getForCommand(sessionId, "bash");
	const runtime = entry.runtime;
	if (runtime === undefined) throw new Error("session runtime is not open");
	const durableId = runtime.session.sessionId;
	return runWithProviderScope(entry.scope, () => {
		const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
			stdio: ["pipe", "ignore", "ignore"],
			env: {},
		});
		if (!child.pid) throw new Error("child did not start");
		const proof = attestSessionSpawn(durableId, child.pid, { dir: join(rig.dir, "spawns") });
		const done = once(child, "exit").then(() => proof.release());
		const finish = async () => {
			child.stdin.end();
			await done;
		};
		return { pid: child.pid, recorded: proof.recorded, finish, [Symbol.asyncDispose]: finish };
	});
}

function changes(rig: Rig, owner: string) {
	return rig.recordsFor(owner).filter((record) => record.type === "session_spawn");
}

// senpi#3529: the two roots share one kernel parent, never one launch history or attachment.
it("attributes concurrent children and their exits only to the attached session that launched them", async () => {
	await using rig = await attachmentRig();
	const a = await rig.session();
	const b = opened(await rig.open("other", { cwd: rig.dir, sessionPath: join(rig.dir, "other.jsonl") }), 1);
	const info = await rig.send("caller", { id: "info", type: "get_protocol_info" });
	expect(await inventory(rig, "caller", a.sessionId, true)).toMatchObject({
		success: true,
		data: {
			durableSessionId: a.durableSessionId,
			hostInstanceId: a.expectedHostInstance,
			seq: 0,
			active: [],
			exited: [],
		},
	});
	expect(info).toMatchObject({ data: { capabilities: expect.arrayContaining(["session_spawns_v1"]) } });
	await using first = launch(rig, a.sessionId);
	await using second = launch(rig, b.sessionId);
	const [attested] = await Promise.all([first.recorded, second.recorded]);
	const identity = attested
		? { attestation: "verified", startedAtMs: expect.any(Number), hostPid: process.pid }
		: { attestation: "unavailable" };
	if (process.platform === "linux" || process.platform === "darwin") expect(attested).toBe(true);
	expect(await inventory(rig, "caller", b.sessionId, true)).toMatchObject({
		success: false,
		errorCode: "session_not_attached",
	});
	expect(await inventory(rig, "caller", a.sessionId)).toMatchObject({
		data: { active: [{ pid: first.pid, ...identity }], exited: [], seq: 2 },
	});
	await first.finish();
	expect(await inventory(rig, "caller", a.sessionId)).toMatchObject({
		data: { active: [], exited: [{ pid: first.pid, ...identity }], seq: 3 },
	});
	expect(await inventory(rig, "other", b.sessionId)).toMatchObject({
		data: { durableSessionId: b.state.sessionId, active: [{ pid: second.pid }], exited: [] },
	});
	expect(changes(rig, "caller")).toMatchObject([
		{ seq: 1, sessionId: a.sessionId, phase: "launched", spawn: { pid: first.pid, attestation: "pending" } },
		{ seq: 2, sessionId: a.sessionId, phase: "identified", spawn: { pid: first.pid, ...identity } },
		{ seq: 3, sessionId: a.sessionId, phase: "exited", spawn: { pid: first.pid, ...identity } },
	]);
	expect(changes(rig, "other")).toEqual([]);
	await rig.close("caller", a.sessionId);
	await second.finish();
	expect(await inventory(rig, "other", b.sessionId)).toMatchObject({
		data: { active: [], exited: [{ pid: second.pid }] },
	});
});

// senpi#3529: a reconnect may use the same client name and routing id, but it is not the old watch.
it("retains the inventory across detach without transferring the old attachment's event grant", async () => {
	await using rig = await attachmentRig();
	const a = await rig.session();
	expect(await inventory(rig, "caller", a.sessionId, true)).toMatchObject({ success: true });
	await using child = launch(rig, a.sessionId);
	await child.recorded;
	await rig.settle();
	expect(changes(rig, "caller")).toHaveLength(2);
	await rig.drop("caller");
	const again = opened(await rig.open("caller", { cwd: rig.dir, sessionPath: a.sessionPath }), 1);
	expect(again.sessionId).toBe(a.sessionId);
	await child.finish();
	expect(await inventory(rig, "caller", a.sessionId)).toMatchObject({
		data: { seq: 3, active: [], exited: [{ pid: child.pid }] },
	});
	expect(changes(rig, "caller")).toHaveLength(2);
});

// senpi#3529: the grant can narrow after the actor accepted a record but before it reaches the socket.
it("withholds an already queued identity from an attachment that lost device_admin", async () => {
	await using rig = await attachmentRig();
	const { sessionId, durableSessionId } = await rig.session();
	const drain = Promise.withResolvers<void>();
	const phases: string[] = [];
	const peer = "slow";
	rig.writer.registerConnection(
		peer,
		{
			writeRaw(line) {
				const frame = JSON.parse(line);
				if (frame.type === "session_spawn") phases.push(frame.phase);
			},
			waitForBackpressure: () => (phases.length ? drain.promise : Promise.resolve()),
		},
		{ launchProof: "proven" },
	);
	const declare = (granted: string[]) =>
		rig.writer.delegations.inspect(peer, { type: "declare_delegation", principal: { deviceId: "reader" }, granted });
	try {
		expect(declare(["observe", "thread", "device_admin"])).toMatchObject({ response: { success: true } });
		await rig.writer.withConnection(peer, async () => {
			expect(await rig.router.handle({ type: "attach_session", sessionId, durableSessionId })).toMatchObject({
				success: true,
			});
			expect(await rig.router.handle({ type: "list_session_spawns", sessionId, watch: true })).toMatchObject({
				success: true,
			});
		});
		await using child = launch(rig, sessionId);
		await child.recorded;
		expect(phases).toEqual(["launched"]);
		expect(declare(["observe"])).toMatchObject({ response: { success: true } });
		drain.resolve();
		await rig.settle();
		expect(phases).toEqual(["launched"]);
	} finally {
		drain.resolve();
		await rig.drop(peer);
	}
});

// senpi#3529: the JSONL command, real runtime, local shell and watch lifetime have to agree.
it("records an RPC bash command without leaking its text, including while event delivery is off", async () => {
	await using host = await statusHost({ deadlineMs: 15_000 });
	const owner = host.client("owner");
	const other = host.client("observer");
	const { sessionId } = dataOf(await owner.request({ type: "open_session", cwd: host.cwd }));
	const list = { type: "list_session_spawns", sessionId };
	expect(await owner.request({ ...list, watch: "yes" })).toMatchObject({ success: false, error: "invalid_watch" });
	expect(dataOf(await owner.request({ ...list, watch: true }))).toMatchObject({ active: [], exited: [] });
	expect(await other.request({ ...list, watch: true })).toMatchObject({
		success: false,
		errorCode: "session_not_attached",
	});
	const bash = { type: "bash", sessionId, command: "echo private-command-marker" };
	const settled = owner.waitFor((event) => event.type === "session_spawn" && event.seq === 3);
	expect(dataOf(await owner.request(bash))).toMatchObject({ exitCode: 0 });
	await settled;
	const first = dataOf(await owner.request({ ...list, watch: false }));
	expect(first).toMatchObject({
		active: [],
		exited: [{ pid: expect.any(Number), spawnId: 1, attestation: expect.stringMatching(/^(verified|unavailable)$/) }],
	});
	expect(dataOf(await owner.request(bash))).toMatchObject({ exitCode: 0 });
	const second = dataOf(await owner.request(list));
	expect(second).toMatchObject({ active: [], exited: [{ spawnId: 1 }, { spawnId: 2 }] });
	const events = owner.inbox.filter((record) => record.type === "session_spawn");
	expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
	expect(events[0]).toMatchObject({ phase: "launched", spawn: { spawnId: 1, attestation: "pending" } });
	// No filesystem barrier on exit: identification can settle on either side of the exit receipt.
	expect(
		events
			.slice(1)
			.map((event) => event.phase)
			.sort(),
	).toEqual(["exited", "identified"]);
	expect(JSON.stringify({ events, second })).not.toContain("private-command-marker");
	expect(other.inbox.some((record) => record.type === "session_spawn")).toBe(false);
});

// senpi#3529: a watch belongs to the attachment, not to the connection name or to a single hold.
it("revokes the watch only on the last release, even if that socket immediately reopens the same file", async () => {
	await using rig = await attachmentRig();
	const a = await rig.session(2);
	const release = { type: "release_attachment", sessionId: a.sessionId } as const;
	expect(await inventory(rig, "caller", a.sessionId, true)).toMatchObject({ success: true });
	expect(await rig.send("caller", { ...release, id: "release-one" })).toMatchObject({ success: true });
	await using child = launch(rig, a.sessionId);
	await child.recorded;
	await rig.settle();
	expect(changes(rig, "caller").map((event) => event.phase)).toEqual(["launched", "identified"]);
	expect(await rig.send("caller", { ...release, id: "release-last" })).toMatchObject({ success: true });
	expect(await inventory(rig, "caller", a.sessionId)).toMatchObject({ errorCode: "session_not_attached" });
	const reopened = opened(await rig.open("caller", { cwd: rig.dir, sessionPath: a.sessionPath }), 1);
	expect(reopened.sessionId).toBe(a.sessionId);
	await child.finish();
	expect(await inventory(rig, "caller", a.sessionId)).toMatchObject({ data: { exited: [{ pid: child.pid }] } });
	expect(changes(rig, "caller")).toHaveLength(2);
});

// senpi#3529: replacing a session keeps its routing handle but must not reuse its audit history or watch.
it("starts a fresh stream after new_session without moving the old watch", async () => {
	await using host = await statusHost({ deadlineMs: 15_000 });
	const owner = host.client("owner");
	const { sessionId } = dataOf(await owner.request({ type: "open_session", cwd: host.cwd }));
	const list = { type: "list_session_spawns", sessionId };
	const first = dataOf(await owner.request({ ...list, watch: true }));
	expect((await owner.request({ type: "new_session", sessionId })).success).toBe(true);
	const second = dataOf(await owner.request(list));
	expect(second.durableSessionId).not.toBe(first.durableSessionId);
	expect(second.streamId).not.toBe(first.streamId);
	expect(second).toMatchObject({ seq: 0, active: [], exited: [] });
	expect(dataOf(await owner.request({ type: "bash", sessionId, command: "echo after-swap" }))).toMatchObject({
		exitCode: 0,
	});
	expect(dataOf(await owner.request(list))).toMatchObject({ active: [], exited: [{ spawnId: 1 }] });
	expect(owner.inbox.filter((record) => record.type === "session_spawn")).toEqual([]);
});
