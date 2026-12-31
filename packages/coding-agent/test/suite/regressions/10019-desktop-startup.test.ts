// senpi#10019: start real socket hosts, with independent endpoints and one local HTTP request counter.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { createGoal, updateGoal } from "../../../src/core/extensions/builtin/goal/store.ts";
import { goalStoreRef } from "../../../src/core/extensions/builtin/goal/store-ref.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { CLIENT_ADMISSION_ENTRY } from "../../../src/modes/rpc/client-admission-record.ts";
import { createHostDaemonPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { recordHandoverParkedSession } from "../../../src/modes/rpc/host-handover-parked.ts";
import { connectAuthenticatedRpcSocket } from "../../../src/modes/rpc/rpc-auth-client.ts";
import { startFakeModelServer } from "../../helpers/rpc-fake-model.ts";
import { MOCK_MODEL, MOCK_PROVIDER, writeRpcModelsJson } from "../../helpers/rpc-hermetic.ts";
import { JsonlPeer } from "../../helpers/rpc-jsonl-peer.ts";
import { scratch, spawnRpc, stopChild, waitForStderr } from "../../helpers/rpc-socket-host-support.ts";
import { engineStarted } from "./7020-killed-mid-run-support.ts";
import { holdAdded, lifecycle, notice } from "./7609-park-work-support.ts";

type Host = ReturnType<typeof scratch>;

async function park(qa: Host, name: string) {
	// The retry spread depends on the durable id. Keep it deterministic across runs.
	const saved = SessionManager.create(
		qa.cwd,
		qa.sessionDir,
		name === "retry" ? { id: "10019000-0000-4000-8000-000000000009" } : {},
	);
	const id = saved.getSessionId();
	const sessionPath = saved.getSessionFile();
	if (!sessionPath) throw new Error("expected a disk session");
	const add = (record: { customType: string; data: unknown }) =>
		saved.appendCustomEntry(record.customType, record.data);
	try {
		saved.appendMessage({ role: "user", content: `fixture-${name}`, timestamp: 1 });
		if (name === "retry")
			saved.appendMessage({
				...fauxAssistantMessage(""),
				content: [],
				stopReason: "error",
				errorMessage: "429 Too Many Requests",
				timestamp: 2,
			});
		else saved.appendMessage(fauxAssistantMessage("Previous answer"));
		if (name === "goal" || name === "paused" || name === "retry") {
			const ref = goalStoreRef(saved, qa.cwd);
			await createGoal(ref, `objective-${name}`);
			if (name === "paused") await updateGoal(ref, { status: "paused" }, "user");
			add(lifecycle(id, 2, { state: "waiting_background" }));
		} else if (name === "queued") {
			add(holdAdded("host-drain"));
			saved.appendCustomEntry(CLIENT_ADMISSION_ENTRY, {
				clientMessageId: "queued-input",
				durableSessionId: id,
				disposition: "queued",
				state: "queued",
				fingerprint: "input",
				prepared: { clientMessageId: "queued-input", text: "pending question", mode: "followUp", enqueueOrder: 1 },
			});
			add(lifecycle(id, 2, { state: "waiting_background" }));
		} else if (name === "child") {
			add(holdAdded("host-drain"));
			saved.appendCustomEntry("session-notice", {
				...(notice("child-complete").data as object),
				producer: "codemode",
				message: {
					role: "custom",
					customType: "senpi-codemode:notification",
					content: "child finished",
					display: false,
					timestamp: 2,
				},
			});
			add(lifecycle(id, 2, { state: "held" }));
		} else if (name.startsWith("idle")) {
			add(lifecycle(id, 2));
		} else {
			engineStarted(saved);
			if (name === "stop") add(holdAdded("session_hold", "session_hold"));
			if (name === "parent") add(holdAdded("parent", "inherited_hold"));
			add(
				lifecycle(id, 2, {
					state: "running",
					runActive: true,
					epochSealed: false,
					runId: name,
					epochOrigin: "automatic",
				}),
			);
		}
	} finally {
		saved.dispose();
		await saved.whenBlobsReleased();
	}
	await recordHandoverParkedSession(createHostDaemonPaths({ socket: qa.socketPath, agentDir: qa.agentDir }).dir, {
		sessionPath,
		durableSessionId: id,
		cwd: qa.cwd,
		retainOnDisconnect: true,
		live: true,
		model: { provider: MOCK_PROVIDER, modelId: MOCK_MODEL },
	});
	return { name, id, sessionPath };
}

async function launch(qa: Host, desktop: boolean) {
	const endpoint = `unix://${qa.socketPath}`;
	const host = spawnRpc(
		["--mode", "rpc", "--listen", endpoint, "--provider", MOCK_PROVIDER, "--model", MOCK_MODEL],
		qa,
		undefined,
		desktop ? { SENPI_DESKTOP_STARTUP_HOLD: "1" } : {},
	);
	await waitForStderr(host, `senpi rpc listening on ${endpoint}`);
	return host;
}

async function connect(qa: Host) {
	const { socket } = await connectAuthenticatedRpcSocket(qa.socketPath, undefined, { keyRoot: qa.agentDir });
	const peer = new JsonlPeer(socket, (line) => socket.write(line));
	let id = 0;
	return {
		ask: (type: string, args: Record<string, unknown> = {}) => peer.request({ type, id: String(++id), ...args }),
		close() {
			peer.close();
			socket.destroy();
		},
	};
}

it("holds the Desktop burst across probes, disconnect and restart; only release admits surviving work once", async () => {
	const desktop = scratch("d");
	const cli = { ...desktop, socketPath: join(desktop.root, "cli.sock") };
	const fake = await startFakeModelServer({ holdWhen: () => true });
	try {
		writeRpcModelsJson(desktop.agentDir, fake.origin);
		await writeFile(join(desktop.agentDir, "settings.json"), JSON.stringify({ enabledBuiltinExtensions: ["goal"] }));
		const eligible = ["engine", "goal", "queued", "child", "retry"];
		const names = [
			...eligible,
			"closed",
			"stop",
			"parent",
			"paused",
			...Array.from({ length: 10 }, (_, i) => `idle-${i}`),
		];
		const parks: Awaited<ReturnType<typeof park>>[] = [];
		for (const name of names) parks.push(await park(desktop, name));
		await park(cli, "cli");
		const observed = () =>
			fake.requests.flatMap((r) => names.filter((name) => r.text.includes(`fixture-${name}`))).sort();
		const first = await launch(desktop, true);
		const probe = await connect(desktop);
		try {
			expect(await probe.ask("get_protocol_info")).toMatchObject({ success: true });
			const inventory = await probe.ask("list_sessions");
			expect(inventory).toMatchObject({ success: true });
			const { instanceId, epoch } = (inventory.data as { desktopStartup: { instanceId: string; epoch: number } })
				.desktopStartup;
			expect(await probe.ask("set_client_info", { width: 80, remoteOrigin: { deviceId: "viewer" } })).toMatchObject({
				success: true,
			});
			expect(await probe.ask("desktop_startup", { instanceId, epoch, action: "release" })).toMatchObject({
				success: false,
				error: "desktop_startup_unavailable",
			});
		} finally {
			probe.close();
		}
		// Wait for an independent, unheld recovery through the same provider, not a quiet-time estimate.
		await launch(cli, false);
		await fake.waitForRequest((r) => r.text.includes("fixture-cli"), 15_000);
		expect(observed()).toEqual([]);
		await stopChild(first);
		await launch(desktop, true);
		const viewer = await connect(desktop);
		try {
			const listed = await viewer.ask("list_sessions");
			const { sessions, desktopStartup } = listed.data as {
				sessions: { sessionId: string; durableSessionId: string; dormant?: boolean }[];
				desktopStartup: { instanceId: string; epoch: number; held: boolean };
			};
			expect(
				sessions
					.filter((row) => row.dormant)
					.map((row) => row.durableSessionId)
					.sort(),
			).toEqual(parks.map((p) => p.id).sort());
			expect(desktopStartup.held).toBe(true);
			expect(await viewer.ask("get_protocol_info")).toMatchObject({ data: { desktopStartup } });
			const closed = sessions.find((row) => row.durableSessionId === parks.find((p) => p.name === "closed")?.id);
			// A live-only control on a dormant handle must not wake it first.
			await viewer.ask("abort", { sessionId: closed?.sessionId });
			expect(await viewer.ask("list_sessions")).toMatchObject({
				data: {
					sessions: expect.arrayContaining([
						expect.objectContaining({ sessionId: closed?.sessionId, dormant: true }),
					]),
				},
			});
			expect(await viewer.ask("close_session", { sessionId: closed?.sessionId })).toMatchObject({ success: true });
			expect(await viewer.ask("open_session", { sessionPath: parks[0].sessionPath })).toMatchObject({
				success: false,
				error: "desktop_startup_held",
			});
			expect(observed()).toEqual([]);
			const release = { instanceId: desktopStartup.instanceId, epoch: desktopStartup.epoch, action: "release" };
			for (let i = 0; i < 2; i++)
				expect(await viewer.ask("desktop_startup", release)).toMatchObject({
					success: true,
					data: { held: false },
				});
			await Promise.all(
				eligible.map((name) => fake.waitForRequest((r) => r.text.includes(`fixture-${name}`), 15_000)),
			);
			expect(observed()).toEqual([...eligible].sort());
			expect(fake.requests).toHaveLength(eligible.length + 1);
			expect(fake.requests.find((r) => r.text.includes("fixture-queued"))?.latest).toContain("pending question");
			expect(fake.requests.find((r) => r.text.includes("fixture-child"))?.latest).toContain("child finished");
			for (const name of ["parent", "stop"]) {
				const row = sessions.find((s) => s.durableSessionId === parks.find((p) => p.name === name)?.id);
				expect(await viewer.ask("get_state", { sessionId: row?.sessionId })).toMatchObject({
					success: true,
					data: {
						holds: expect.arrayContaining([
							expect.objectContaining({
								kind: name === "stop" ? "session_hold" : "inherited_hold",
								key: name === "stop" ? "session_hold" : "parent",
							}),
						]),
					},
				});
			}
			const engine = sessions.find((row) => row.durableSessionId === parks[0].id);
			const target = { sessionId: engine?.sessionId };
			expect(await viewer.ask("attach_session", { ...target, durableSessionId: parks[0].id })).toMatchObject({
				success: true,
			});
			expect(await viewer.ask("get_state", target)).toMatchObject({ data: { isStreaming: true } });
			const rearmed = await viewer.ask("desktop_startup", { ...release, action: "hold" });
			expect(rearmed).toMatchObject({ success: true, data: { held: true, epoch: desktopStartup.epoch + 1 } });
			const heldRows = await viewer.ask("list_sessions");
			expect(heldRows).toMatchObject({
				data: {
					sessions: expect.arrayContaining([
						expect.objectContaining({
							...target,
							hold: expect.objectContaining({ kind: "unattended", key: "desktop-startup", queueDepth: 0 }),
						}),
					]),
				},
			});
			expect(await viewer.ask("abort", { ...target, keepQueued: true })).toMatchObject({
				success: false,
				error: "desktop_startup_held",
			});
			expect(await viewer.ask("abort_retry", target)).toMatchObject({ success: true });
			expect(await viewer.ask("clear_queue", target)).toMatchObject({ success: true });
			expect(await viewer.ask("get_state", target)).toMatchObject({ data: { isStreaming: true } });
			expect(await viewer.ask("abort", { ...target, awaitIdle: true })).toMatchObject({ success: true });
			expect(await viewer.ask("get_state", target)).toMatchObject({ data: { isStreaming: false } });
			expect(await viewer.ask("get_protocol_info")).toMatchObject({ data: { desktopStartup: { held: true } } });
			expect(await viewer.ask("desktop_startup", release)).toMatchObject({
				success: false,
				error: "stale_desktop_startup",
			});
			const goal = sessions.find((row) => row.durableSessionId === parks.find((p) => p.name === "goal")?.id);
			const next = { ...release, epoch: desktopStartup.epoch + 1 };
			expect(
				await viewer.ask("desktop_startup", { ...next, action: "stop", sessionId: goal?.sessionId }),
			).toMatchObject({ success: true });
			expect(await viewer.ask("desktop_startup", next)).toMatchObject({ success: true, data: { held: false } });
			expect(await viewer.ask("get_state", { sessionId: goal?.sessionId })).toMatchObject({
				success: true,
				data: { paused: true },
			});
			expect(observed()).toEqual([...eligible].sort());
		} finally {
			viewer.close();
		}
	} finally {
		await fake.close();
	}
});
