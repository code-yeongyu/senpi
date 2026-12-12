// Regression for senpi issue #7044 (the enforcement half): a host that refuses a handoff must not be drained by the
// requester it refused. Its refusal used to be advisory - the verdict was logged and returned, but nothing was kept, and
// a bare SIGUSR1 to the supervisor (or to its host child) still drained it, so a requester that ignored `older_engine`
// could replace it anyway. The host now issues a single-use, time-bounded grant bound to the connection that asked, and
// drains for a handoff only when that grant is presented back (`drain_for_handoff`); a bare SIGUSR1 is ignored and
// logged. Every case runs against a real supervised host; explicit operator stops keep working.
import { spawnSync } from "node:child_process";
import { watch } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type EngineBuildIdentity, engineBuildIdentityFrom } from "../../../src/core/engine-build-identity.ts";
import { createHostDaemonPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { ensureHost } from "../../../src/modes/rpc/host-ensure.ts";
import { handoffHost } from "../../../src/modes/rpc/host-handoff.ts";
import { signalGeneration, stopHost } from "../../../src/modes/rpc/host-stop.ts";
import {
	generationEnv,
	type JsonlPeer,
	openedSessionId,
	processAlive,
	reapProcessesUnder,
	supervisorLaunch,
	waitForPidGone,
	type WireRecord,
} from "../../helpers/rpc-generation-support.ts";
import { connect, dataOf, type HandoverRig, startHandoverRig } from "../../helpers/rpc-idle-handover-support.ts";
import { probeSandboxHost } from "../../helpers/rpc-sandbox-host.ts";
import { skipWithoutSupervisedHost } from "../../helpers/supervised-host-prerequisite.ts";

const OLDER: EngineBuildIdentity = engineBuildIdentityFrom({ version: "2000.1.1" });
const NEWER: EngineBuildIdentity = engineBuildIdentityFrom({ version: "2999.1.1" });
const IGNORED_SIGUSR1 = /ignored SIGUSR1/g;

const rigs: HandoverRig[] = [];
const peers: JsonlPeer[] = [];
const pids: number[] = [];

afterEach(async () => {
	for (const peer of peers.splice(0)) peer.destroy();
	for (const pid of pids.splice(0)) if (signalGeneration(pid, "SIGKILL")) await waitForPidGone(pid, 20_000);
	for (const rig of rigs.splice(0)) {
		await reapProcessesUnder(rig.qa.root);
		await rm(rig.qa.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
}, 120_000);

async function rig(label: string): Promise<HandoverRig> {
	const started = await startHandoverRig(label);
	rigs.push(started);
	pids.push(started.firstPid);
	return started;
}

function admit(id: string, engine: EngineBuildIdentity): WireRecord {
	return { id, type: "admit_handoff", successor_engine: { text: engine.text, ordinal: engine.ordinal } };
}

function stderrLog(host: HandoverRig): string {
	return createHostDaemonPaths({ socket: host.qa.socket, agentDir: host.qa.agentDir }).stderrLog;
}

async function logMatches(file: string, pattern: RegExp): Promise<number> {
	const text = await readFile(file, "utf8").catch(() => "");
	return text.match(pattern)?.length ?? 0;
}

/** Resolves once `file` holds at least `count` matches of `pattern`: the host has handled what it logs. */
async function waitForLog(file: string, pattern: RegExp, count: number, timeoutMs = 20_000): Promise<void> {
	const watcher = watch(dirname(file), { persistent: false });
	try {
		const deadline = Date.now() + timeoutMs;
		while ((await logMatches(file, pattern)) < count) {
			const left = deadline - Date.now();
			if (left <= 0) throw new Error(`${file} never logged ${count}x ${pattern}`);
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, Math.min(left, 500));
				watcher.once("change", () => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
	} finally {
		watcher.close();
	}
}

/** The supervisor's host child: the one process whose parent is the supervisor. */
function hostChildOf(supervisorPid: number): number {
	const listing = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout;
	const children = listing
		.split("\n")
		.map((line) => line.trim().split(/\s+/).map(Number))
		.filter(([pid, ppid]) => ppid === supervisorPid && pid !== undefined && pid > 0)
		.map(([pid]) => pid as number);
	if (children.length !== 1)
		throw new Error(`expected one host child of ${supervisorPid}, found ${children.join(",")}`);
	return children[0] as number;
}

/** The incumbent is still the same generation, still serving, and the session it held still answers. */
async function expectIncumbentServing(host: HandoverRig, holder: JsonlPeer, sessionId: string): Promise<void> {
	expect(processAlive(host.firstPid)).toBe(true);
	const info = await probeSandboxHost(host.qa);
	expect(info?.instanceId).toBe(host.instanceId);
	expect(info?.lifecycle).not.toBe("stopping");
	expect(await holder.request({ id: `state-${Date.now()}`, type: "get_state", sessionId })).toMatchObject({
		success: true,
	});
	// A draining host admits no new work: a fresh connection still opens a session here.
	const fresh = await connect(host, peers);
	expect(await fresh.request({ id: "open-fresh", type: "open_session", cwd: host.qa.cwd })).toMatchObject({
		success: true,
	});
}

async function ensureAttaches(host: HandoverRig): Promise<void> {
	const attached = await ensureHost({
		socket: host.qa.socket,
		agentDir: host.qa.agentDir,
		hostArgs: [...host.buildA.hostArgs],
		env: generationEnv(host.qa),
		_test: { readinessTimeoutMs: 60_000, launch: supervisorLaunch },
	});
	await attached.release?.();
	expect(attached).toMatchObject({ pid: host.firstPid, reused: true });
}

describe.skipIf(skipWithoutSupervisedHost("7044-refused-requester-cannot-drain"))(
	"a refused requester cannot drain the incumbent",
	() => {
		it("ignores a bare SIGUSR1 from a requester that was refused older_engine", async () => {
			const host = await rig("refused-sigusr1");
			await ensureAttaches(host);
			const holder = await connect(host, peers);
			const sessionId = openedSessionId(
				await holder.request({ id: "open", type: "open_session", cwd: host.qa.cwd }),
			);
			const requester = await connect(host, peers);
			expect(dataOf(await requester.request(admit("admit-older", OLDER)))).toMatchObject({
				refused: "older_engine",
			});
			const log = stderrLog(host);
			const before = await logMatches(log, IGNORED_SIGUSR1);

			// The requester ignores the refusal and signals both processes of the incumbent generation.
			expect(signalGeneration(host.firstPid, "SIGUSR1")).toBe(true);
			expect(signalGeneration(hostChildOf(host.firstPid), "SIGUSR1")).toBe(true);
			await waitForLog(log, IGNORED_SIGUSR1, before + 2);

			await expectIncumbentServing(host, holder, sessionId);
			await ensureAttaches(host);
		});

		it("refuses drain_for_handoff that presents no live grant of its own connection", async () => {
			const host = await rig("refused-drain");
			const holder = await connect(host, peers);
			const sessionId = openedSessionId(
				await holder.request({ id: "open", type: "open_session", cwd: host.qa.cwd }),
			);
			const refused = await connect(host, peers);
			expect(dataOf(await refused.request(admit("admit-older", OLDER)))).toMatchObject({ refused: "older_engine" });
			const drain = (id: string, admission_id: unknown) => ({ id, type: "drain_for_handoff", admission_id });

			expect(dataOf(await refused.request(drain("guess", "00000000-0000-4000-8000-000000000000")))).toMatchObject({
				refused: "unknown_admission",
			});
			// A grant issued to another connection is not this connection's to use.
			const granted = await connect(host, peers);
			const grant = dataOf(await granted.request(admit("admit-newer", NEWER)));
			expect(grant).toMatchObject({ admitted: true, admission_id: expect.any(String) });
			expect(dataOf(await refused.request(drain("stolen", grant.admission_id)))).toMatchObject({
				refused: "unknown_admission",
			});
			// A grant ends with the connection it was issued on.
			granted.destroy();
			const reconnected = await connect(host, peers);
			expect(dataOf(await reconnected.request(drain("replayed", grant.admission_id)))).toMatchObject({
				refused: "unknown_admission",
			});

			await expectIncumbentServing(host, holder, sessionId);
		});

		it("still completes an admitted handoff, draining the incumbent through its grant", async () => {
			const host = await rig("admitted");
			const result = await handoffHost({
				socket: host.qa.socket,
				agentDir: host.qa.agentDir,
				hostArgs: [...host.buildB.hostArgs],
				env: generationEnv(host.qa),
				successorEngine: NEWER,
				_test: { launch: supervisorLaunch, readinessTimeoutMs: 20_000 },
			});

			expect(result).toMatchObject({ action: "handoff" });
			if (result.action === "handoff") pids.push(result.pid);
			expect((await probeSandboxHost(host.qa))?.instanceId).not.toBe(host.instanceId);
			await waitForLog(stderrLog(host), /draining for the admitted handoff/g, 1);
			expect(await waitForPidGone(host.firstPid, 60_000)).toBe(true);
		});

		it("still drains on an operator's host stop --drain", async () => {
			const host = await rig("operator-drain");

			const stopped = await stopHost({
				socket: host.qa.socket,
				agentDir: host.qa.agentDir,
				drain: true,
				waitMs: 60_000,
			});

			expect(stopped).toMatchObject({ action: "drained", pid: host.firstPid, exited: true });
		});

		it("still stops on an operator's host stop", async () => {
			const host = await rig("operator-stop");

			const stopped = await stopHost({ socket: host.qa.socket, agentDir: host.qa.agentDir });

			expect(stopped).toMatchObject({ action: "stopped", pid: host.firstPid });
			expect(await waitForPidGone(host.firstPid, 60_000)).toBe(true);
		});
	},
);
