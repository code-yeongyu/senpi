// Regression for senpi issue #7044 (the engine a host judges): the successor engine a host admitted was the one the
// requester STATED, five numbers off the wire, so a requester that claimed a newer engine could be admitted and then put
// an older one on the public socket - and losing the public socket drained the incumbent into it regardless. The host
// now checks the engine the generation that took its public socket reports for itself: an admitted drain whose
// successor reports another engine than the grant admitted is refused `successor_mismatch`, and a supervisor whose
// public socket an older (or unorderable) engine took keeps serving instead of draining into it. A replacer that runs a
// newer engine still drains the incumbent, and one that does not answer at all is covered by the #1893 regression.
import { type ChildProcess, spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type EngineBuildIdentity, engineBuildIdentityFrom } from "../../../src/core/engine-build-identity.ts";
import { signalGeneration } from "../../../src/modes/rpc/host-stop.ts";
import { daemonLogOf, waitForLog } from "../../helpers/host-daemon-log-wait.ts";
import {
	type JsonlPeer,
	openedSessionId,
	processAlive,
	reapProcessesUnder,
	waitForPidGone,
} from "../../helpers/rpc-generation-support.ts";
import { connect, dataOf, type HandoverRig, startHandoverRig } from "../../helpers/rpc-idle-handover-support.ts";
import { skipWithoutSupervisedHost } from "../../helpers/supervised-host-prerequisite.ts";

const OLDER: EngineBuildIdentity = engineBuildIdentityFrom({ version: "2000.1.1" });
const NEWER: EngineBuildIdentity = engineBuildIdentityFrom({ version: "2999.1.1" });
const KEPT_SERVING = /another generation owns the public socket but .*still serving/g;

const rigs: HandoverRig[] = [];
const peers: JsonlPeer[] = [];
const pids: number[] = [];
const replacers: ChildProcess[] = [];

afterEach(async () => {
	for (const peer of peers.splice(0)) peer.destroy();
	for (const replacer of replacers.splice(0)) replacer.kill("SIGKILL");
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

/** Another generation takes the public socket (rename over it) and answers `get_protocol_info` as `engine`. */
function takePublicSocket(host: HandoverRig, engine: EngineBuildIdentity): void {
	const identity = {
		instanceId: "replacer",
		generation: 99,
		engineVersion: engine.text,
		engineOrdinal: engine.ordinal,
	};
	const replacer = spawn(
		process.execPath,
		[
			join(import.meta.dirname, "../../fixtures/rpc-host-fixture.mjs"),
			host.qa.socket,
			"fixture-version",
			"multi_session,extension_events",
			"answer",
			JSON.stringify(identity),
		],
		{ stdio: "ignore" },
	);
	replacers.push(replacer);
}

/** The incumbent is the same live process, and the session it held still answers on the connection that held it. */
async function expectIncumbentServing(host: HandoverRig, holder: JsonlPeer, sessionId: string): Promise<void> {
	expect(processAlive(host.firstPid)).toBe(true);
	expect(await holder.request({ id: `state-${Date.now()}`, type: "get_state", sessionId })).toMatchObject({
		success: true,
	});
}

describe.skipIf(skipWithoutSupervisedHost("7044-admitted-engine-cross-check"))(
	"the engine that took the public socket, not the one a requester stated",
	() => {
		it("keeps serving when a generation of an older engine takes the public socket", async () => {
			const host = await rig("xc-older");
			const holder = await connect(host, peers);
			const sessionId = openedSessionId(
				await holder.request({ id: "open", type: "open_session", cwd: host.qa.cwd }),
			);

			takePublicSocket(host, OLDER);
			await waitForLog(daemonLogOf(host.qa), KEPT_SERVING, 1);

			await expectIncumbentServing(host, holder, sessionId);
		});

		it("refuses an admitted drain when the successor reports another engine than the grant admitted", async () => {
			const host = await rig("xc-mismatch");
			const holder = await connect(host, peers);
			const sessionId = openedSessionId(
				await holder.request({ id: "open", type: "open_session", cwd: host.qa.cwd }),
			);
			const requester = await connect(host, peers);
			const grant = dataOf(
				await requester.request({
					id: "admit",
					type: "admit_handoff",
					successor_engine: { text: NEWER.text, ordinal: NEWER.ordinal },
				}),
			);
			expect(grant).toMatchObject({ admitted: true, admission_id: expect.any(String) });

			// The requester claimed a newer engine, then put an older one on the public socket.
			takePublicSocket(host, OLDER);
			await waitForLog(daemonLogOf(host.qa), KEPT_SERVING, 1);
			const drained = dataOf(
				await requester.request({ id: "drain", type: "drain_for_handoff", admission_id: grant.admission_id }),
			);

			expect(drained).toMatchObject({ refused: "successor_mismatch", detail: expect.stringContaining(OLDER.text) });
			await expectIncumbentServing(host, holder, sessionId);
		});

		it("still drains into a generation of a newer engine that takes the public socket", async () => {
			const host = await rig("xc-newer");

			takePublicSocket(host, NEWER);

			expect(await waitForPidGone(host.firstPid, 90_000)).toBe(true);
		});
	},
);
