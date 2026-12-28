import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
	type JsonlPeer,
	reapGenerations,
	reapProcessesUnder,
	waitForPidGone,
} from "./helpers/rpc-generation-support.ts";
import { beginHandoverCommand, connect, dataOf, startHandoverRig } from "./helpers/rpc-idle-handover-support.ts";
import { probeSandboxHost } from "./helpers/rpc-sandbox-host.ts";

const scratches: { root: string }[] = [];
const peers: JsonlPeer[] = [];
const pids: number[] = [];

afterEach(async () => {
	for (const peer of peers.splice(0)) peer.destroy();
	await reapGenerations(pids.splice(0));
	for (const qa of scratches.splice(0)) {
		await reapProcessesUnder(qa.root);
		await rm(qa.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
});

describe.skipIf(process.platform === "win32")("host-initiated handover ignores the old registration env name", () => {
	it("completes when a stale SENPI_RPC_HOST_REGISTRATION_FD=5 is in the request env", async () => {
		const rig = await startHandoverRig("orphan-handover-env");
		scratches.push(rig.qa);
		pids.push(rig.firstPid);
		const caller = await connect(rig, peers);
		const base = beginHandoverCommand(rig);
		const env = { ...(base.env as Record<string, string>), SENPI_RPC_HOST_REGISTRATION_FD: "5" };
		const answer = dataOf(await caller.request({ ...base, env }, 120_000));
		expect(answer).toMatchObject({ operation_id: "op-1", state: "handover_completed" });
		const successor = answer.successor as { pid: number; runtimeBuildId: string };
		pids.push(successor.pid);
		expect(successor.runtimeBuildId).toBe(rig.buildB.runtimeBuildId);
		const after = await probeSandboxHost(rig.qa);
		expect(after?.runtimeBuildId).toBe(rig.buildB.runtimeBuildId);
		expect(await waitForPidGone(rig.firstPid, 45_000)).toBe(true);
	});
});
