// #10019: replacement generations on a real supervised public endpoint.
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createHostDaemonPaths, generationPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { ensureHost } from "../../../src/modes/rpc/host-ensure.ts";
import { recordHandoverParkedSession } from "../../../src/modes/rpc/host-handover-parked.ts";
import { startFakeModelServer } from "../../helpers/rpc-fake-model.ts";
import {
	generationEnv,
	JsonlPeer,
	MOCK_MODEL,
	MOCK_PROVIDER,
	reapProcessesUnder,
	supervisorLaunch,
	waitForPidGone,
} from "../../helpers/rpc-generation-support.ts";
import {
	beginHandoverCommand,
	dataOf,
	type HandoverRig,
	startHandoverRig,
} from "../../helpers/rpc-idle-handover-support.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { answer, engineStarted } from "./7020-killed-mid-run-support.ts";
import { lifecycle } from "./7609-park-work-support.ts";

const launchHold = { SENPI_DESKTOP_STARTUP_HOLD: "1" };
const paths = ({ qa }: HandoverRig) => createHostDaemonPaths({ socket: qa.socket, agentDir: qa.agentDir });

async function state(peer: JsonlPeer, id: string) {
	const reply = await peer.request({ id, type: "get_protocol_info" });
	expect(reply.success).toBe(true);
	return dataOf(reply);
}

async function release(peer: JsonlPeer, instanceId: string, id: string) {
	return peer.request({ type: "desktop_startup", id, action: "release", instanceId, epoch: 1 });
}

async function fixture(
	run: (rig: HandoverRig, model: Awaited<ReturnType<typeof startFakeModelServer>>, peer: JsonlPeer) => Promise<void>,
) {
	const model = await startFakeModelServer({ holdWhen: () => true });
	try {
		const rig = await startHandoverRig("ds", model.origin, launchHold);
		try {
			const { qa } = rig;
			await writeFile(join(qa.agentDir, "settings.json"), JSON.stringify({ enabledBuiltinExtensions: ["goal"] }));
			const peer = await JsonlPeer.connect(qa.socket);
			try {
				expect(await state(peer, "first")).toMatchObject({
					desktopStartup: { instanceId: rig.instanceId, held: true, epoch: 1 },
				});
				await run(rig, model, peer);
			} finally {
				peer.destroy();
			}
		} finally {
			await reapProcessesUnder(rig.qa.root);
			await rm(rig.qa.root, { recursive: true, force: true });
		}
	} finally {
		await model.close();
	}
}

async function park(rig: HandoverRig) {
	const { qa } = rig;
	const saved = SessionManager.create(qa.cwd, qa.sessionDir);
	const durableSessionId = saved.getSessionId();
	const sessionPath = saved.getSessionFile();
	if (!sessionPath) throw new Error("Missing fixture path");
	try {
		saved.appendMessage({ role: "user", content: "generation fixture", timestamp: 1 });
		saved.appendMessage(answer("Previous turn"));
		engineStarted(saved);
		const entry = lifecycle(durableSessionId, 2, {
			state: "running",
			runActive: true,
			epochSealed: false,
			runId: "cut",
			epochOrigin: "automatic",
		});
		saved.appendCustomEntry(entry.customType, entry.data);
	} finally {
		saved.dispose();
		await saved.whenBlobsReleased();
	}
	await recordHandoverParkedSession(paths(rig).dir, {
		sessionPath,
		durableSessionId,
		cwd: qa.cwd,
		retainOnDisconnect: true,
		live: true,
		model: { provider: MOCK_PROVIDER, modelId: MOCK_MODEL },
	});
}

async function verifyReplacement(rig: HandoverRig, model: Awaited<ReturnType<typeof startFakeModelServer>>) {
	const peer = await JsonlPeer.connect(rig.qa.socket);
	try {
		const info = await state(peer, "replacement");
		expect(info.instanceId).not.toBe(rig.instanceId);
		expect(info.desktopStartup).toEqual({ instanceId: info.instanceId, epoch: 1, held: true });
		expect(await release(peer, rig.instanceId, "late")).toMatchObject({
			success: false,
			error: "stale_desktop_startup",
		});
		expect(dataOf(await peer.request({ type: "list_sessions", id: "inventory" }))).toMatchObject({
			sessions: [{ dormant: true }],
			desktopStartup: info.desktopStartup,
		});
		expect(model.requests).toHaveLength(0);
		expect(await release(peer, String(info.instanceId), "ready")).toMatchObject({
			success: true,
			data: { held: false },
		});
		await model.waitForRequest(() => true, 15_000);
		expect(model.requests).toHaveLength(1);
	} finally {
		peer.destroy();
	}
}

it("a crashed supervised child ends its supervisor; the next Desktop ensure requires fresh readiness", async () => {
	await fixture(async (rig, model, peer) => {
		expect(await release(peer, rig.instanceId, "first-ready")).toMatchObject({ success: true });
		await park(rig);
		const { qa } = rig;
		const generation = generationPaths(paths(rig), rig.instanceId);
		const { pid } = JSON.parse(await readFile(generation.childPidFile, "utf8"));
		expect(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid).toBe(true);
		process.kill(pid, "SIGKILL");
		expect(await waitForPidGone(rig.firstPid, 60_000)).toBe(true);
		await ensureHost({
			socket: qa.socket,
			agentDir: qa.agentDir,
			hostArgs: [...rig.buildA.hostArgs],
			env: { ...generationEnv(qa), ...launchHold },
			_test: { launch: supervisorLaunch },
		});
		await verifyReplacement(rig, model);
	});
});

it.each([true, false])("a real update respects the outgoing hold (held=%s)", async (held) => {
	await fixture(async (rig, model, peer) => {
		if (!held) expect(await release(peer, rig.instanceId, "ready")).toMatchObject({ success: true });
		await park(rig);
		const reply = dataOf(await peer.request(beginHandoverCommand(rig)));
		expect(reply).toMatchObject({ state: "handover_completed" });
		peer.destroy();
		if (held) await verifyReplacement(rig, model);
		else {
			await model.waitForRequest(() => true, 15_000);
			expect(model.requests).toHaveLength(1);
		}
	});
});
