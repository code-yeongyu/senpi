// Regression for senpi issue #7018: a host on a NEWER engine was handed down to an older desktop runtime's
// engine (forced handoff and idle handover alike), moving every session to it and dropping find_session.
// A handoff onto a newer host is refused `older_engine` and leaves the host, its generation and its sessions
// untouched; an upgrade, an equal build and an explicit downgrade still hand off. The ordering itself is
// pinned in test/suite/engine-build-identity.test.ts. senpi#7040 (gate a3): a successor whose engine is stated as an
// omo version ([5,1,78,0,0]) is not proven not older than a CalVer host, so it is refused the same way. senpi#7044: the
// engine judged is the one the successor BINARY reports for itself, never the requester's build, and a binary that
// reports none is refused the same way; an idle handover's allow_downgrade counts only with the operator's consent.
import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { type EngineBuildIdentity, engineBuildIdentityFrom } from "../../../src/core/engine-build-identity.ts";
import { createHostDaemonPaths, generationPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { grantDowngradeConsent } from "../../../src/modes/rpc/host-downgrade-consent.ts";
import { handoffHost } from "../../../src/modes/rpc/host-handoff.ts";
import { signalGeneration } from "../../../src/modes/rpc/host-stop.ts";
import {
	generationEnv,
	type JsonlPeer,
	openedSessionId,
	processAlive,
	reapProcessesUnder,
	reportingLaunch,
	supervisorLaunch,
	waitForPidGone,
} from "../../helpers/rpc-generation-support.ts";
import {
	beginHandoverCommand,
	connect,
	dataOf,
	type HandoverRig,
	startHandoverRig,
} from "../../helpers/rpc-idle-handover-support.ts";
import { probeSandboxHost } from "../../helpers/rpc-sandbox-host.ts";

const OLDER: EngineBuildIdentity = engineBuildIdentityFrom({ version: "2000.1.1" });
const NEWER: EngineBuildIdentity = engineBuildIdentityFrom({ version: "2999.1.1" });
// senpi#7040: a compiled omo 5.1.78 states its omo version as its engine ([5,1,78,0,0]); it is never proven not older.
const OMO_VERSION: EngineBuildIdentity = engineBuildIdentityFrom({ version: "5.1.78" });

function wireEngine(identity: EngineBuildIdentity): { text: string; ordinal: readonly number[] } {
	return { text: identity.text, ordinal: identity.ordinal };
}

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

/** The host still serves the same generation, and the session opened on it still answers. */
async function expectServing(host: HandoverRig, caller: JsonlPeer, sessionId: string): Promise<void> {
	const after = await probeSandboxHost(host.qa);
	expect(after?.instanceId).toBe(host.instanceId);
	expect(after?.generation).toBe(host.generation);
	expect(processAlive(host.firstPid)).toBe(true);
	expect(await caller.request({ id: "state", type: "get_state", sessionId })).toMatchObject({ success: true });
}

/**
 * A handoff to a successor binary that reports `reports` as its engine (`undefined`: reports none, like a binary from
 * before the report argv), or to this checkout's own binary (`"this-build"`).
 */
function directHandoff(
	host: HandoverRig,
	options: { reports: EngineBuildIdentity | undefined | "this-build"; allowDowngrade?: boolean },
) {
	let spawned = false;
	const result = handoffHost({
		socket: host.qa.socket,
		agentDir: host.qa.agentDir,
		hostArgs: [...host.buildB.hostArgs],
		env: generationEnv(host.qa),
		...(options.allowDowngrade === true && { allowDowngrade: true }),
		_test: {
			launch: options.reports === "this-build" ? supervisorLaunch : reportingLaunch(options.reports),
			readinessTimeoutMs: 20_000,
			afterSpawn: async () => {
				spawned = true;
			},
		},
	});
	return { result, spawned: () => spawned };
}

describe.skipIf(process.platform === "win32")("a handoff onto a newer engine", () => {
	it.each([
		["reports an older engine", OLDER],
		["reports an engine stated as an omo version", OMO_VERSION],
		["reports no engine at all", undefined],
	])(
		"refuses a newer host asked to hand over to a binary that %s, and keeps its sessions",
		async (_label, reports) => {
			const host = await rig("oe-direct");
			const caller = await connect(host, peers);
			const sessionId = openedSessionId(
				await caller.request({ id: "open", type: "open_session", cwd: host.qa.cwd }),
			);

			const handoff = directHandoff(host, { reports });
			const result = await handoff.result;

			expect(result).toMatchObject({ action: "refuse", reason: "older_engine" });
			expect(handoff.spawned()).toBe(false);
			await expectServing(host, caller, sessionId);
		},
	);

	it("refuses an idle handover to an older engine, to one stated as an omo version, and to a requester that does not state its engine", async () => {
		const host = await rig("oe-idle");
		const caller = await connect(host, peers);
		const sessionId = openedSessionId(await caller.request({ id: "open", type: "open_session", cwd: host.qa.cwd }));

		const older = dataOf(
			await caller.request(beginHandoverCommand(host, { target_engine: wireEngine(OLDER) }), 120_000),
		);
		const unstated = dataOf(
			await caller.request(beginHandoverCommand(host, { operation_id: "op-2", target_engine: undefined }), 120_000),
		);
		const omoVersion = dataOf(
			await caller.request(
				beginHandoverCommand(host, { operation_id: "op-3", target_engine: wireEngine(OMO_VERSION) }),
				120_000,
			),
		);

		expect(older).toMatchObject({ refused: "older_engine" });
		expect(unstated).toMatchObject({ refused: "older_engine" });
		expect(omoVersion).toMatchObject({ refused: "older_engine" });
		await expectServing(host, caller, sessionId);
	});

	it("hands over to an older engine when the caller explicitly allows the downgrade", async () => {
		const host = await rig("oe-allow");

		const result = await directHandoff(host, { reports: OLDER, allowDowngrade: true }).result;

		expect(result).toMatchObject({ action: "handoff" });
		if (result.action === "handoff") pids.push(result.pid);
		expect((await probeSandboxHost(host.qa))?.instanceId).not.toBe(host.instanceId);
	});

	it("ignores an idle-handover requester's allow_downgrade that no operator consent backs", async () => {
		const host = await rig("oe-idle-forged");
		const caller = await connect(host, peers);
		const sessionId = openedSessionId(await caller.request({ id: "open", type: "open_session", cwd: host.qa.cwd }));

		const bare = dataOf(
			await caller.request(
				beginHandoverCommand(host, { target_engine: wireEngine(OLDER), allow_downgrade: true }),
				120_000,
			),
		);
		const forged = dataOf(
			await caller.request(
				beginHandoverCommand(host, {
					operation_id: "op-2",
					target_engine: wireEngine(OLDER),
					allow_downgrade: true,
					downgrade_consent: "guessed",
				}),
				120_000,
			),
		);

		expect(bare).toMatchObject({ refused: "older_engine" });
		expect(forged).toMatchObject({ refused: "older_engine" });
		await expectServing(host, caller, sessionId);
	});

	it("hands over to an idle-handover requester whose allow_downgrade the operator consented to", async () => {
		const host = await rig("oe-idle-allow");
		const caller = await connect(host, peers);
		const generationDir = generationPaths(createHostDaemonPaths(host.qa), host.instanceId).dir;
		const consent = await grantDowngradeConsent(generationDir);

		const answer = dataOf(
			await caller.request(
				beginHandoverCommand(host, {
					target_engine: wireEngine(OLDER),
					allow_downgrade: true,
					downgrade_consent: consent,
				}),
				120_000,
			),
		);

		expect(answer).toMatchObject({ state: "handover_completed" });
	});

	it.each<[string, EngineBuildIdentity | "this-build"]>([
		["a binary that reports a newer", NEWER],
		["this checkout's own binary, an equal", "this-build"],
	])("still hands over to %s engine", async (_label, reports) => {
		const host = await rig("oe-upgrade");

		const result = await directHandoff(host, { reports }).result;

		expect(result).toMatchObject({ action: "handoff" });
		if (result.action === "handoff") pids.push(result.pid);
	});
});
