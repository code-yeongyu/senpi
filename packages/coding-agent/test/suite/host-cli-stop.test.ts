/**
 * `senpi host stop` against a daemon another client is using.
 *
 * A hard stop ends every session the daemon holds - including the ones that belong to other clients
 * of the same machine-wide host - so the carve-out this suite pins is the whole point of the
 * command: a plain `stop` refuses while somebody else is attached and SAYS what it counted, and
 * only `--force` goes through. The other client here is a real second connection holding a real
 * session, because a count the host did not produce would prove nothing.
 */
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeModelServer, MOCK_MODEL, MOCK_PROVIDER, startFakeModelServer } from "../helpers/rpc-fake-model.ts";
import { JsonlPeer, openedSessionId } from "../helpers/rpc-generation-support.ts";
import { writeRpcModelsJson } from "../helpers/rpc-hermetic.ts";
import { waitForPidGone } from "../helpers/spawned-host-reaper.ts";
import {
	type HostCliSandbox,
	hostCliSandbox,
	onlyJsonLine,
	runHostCli,
	sweepHostCliSandboxes,
} from "./host-cli-support.ts";

const peers: JsonlPeer[] = [];
const models: FakeModelServer[] = [];

afterEach(async () => {
	for (const peer of peers.splice(0)) peer.destroy();
	for (const model of models.splice(0)) await model.close();
	await sweepHostCliSandboxes();
}, 120_000);

describe.skipIf(process.platform === "win32")("senpi host stop", () => {
	it("refuses while another client holds a session, and names the counts", async () => {
		const qa = await occupiedDaemon("busy");

		const result = await runHostCli(qa.sandbox, ["stop", "--json"]);

		expect(result.exitCode).toBe(3);
		const payload = onlyJsonLine(result);
		// senpi#10021: the session check refused before any registration proof.
		expect(payload).toMatchObject({
			action: "refuse",
			reason: "sessions_live",
			probe: "answered",
			registration: "unknown",
			inventory: "senpi host status --all",
		});
		expect(payload.sessions).toEqual({
			total: 1,
			interactive: 1,
			worker: 0,
			retained: 0,
			foreign_attached: 1,
			foreign_retained: 0,
			dormant: 0,
		});
		// The refusal left the daemon alone: it is still answering.
		expect(onlyJsonLine(await runHostCli(qa.sandbox, ["status", "--json"]))).toMatchObject({ reachable: true });
	}, 120_000);

	it("stops past a foreign session when the operator forces it", async () => {
		const qa = await occupiedDaemon("forced");

		const result = await runHostCli(qa.sandbox, ["stop", "--json", "--force"]);

		expect(result.exitCode).toBe(0);
		const payload = onlyJsonLine(result);
		expect(payload).toMatchObject({ action: "stopped", pid: qa.pid });
		// The counts are still reported: forcing is an override, not a silence.
		expect(payload.sessions).toMatchObject({ total: 1, foreign_attached: 1 });
		expect(await waitForPidGone(qa.pid, 30_000)).toBe(true);
		await expect(stat(qa.sandbox.socket)).rejects.toMatchObject({ code: "ENOENT" });
	}, 120_000);

	// senpi#9877: a parked session is listed but not held, so it is counted apart and never refuses a stop.
	it("counts a parked session apart, and stops once only parked sessions are left", async () => {
		const qa = await daemon("parked");
		const parkedHandle = await openSession(qa, { retain_on_disconnect: true });
		const settled = qa.peer.waitFor(
			(record) => record.type === "agent_settled" && record.sessionId === parkedHandle,
			30_000,
		);
		// A session parked before its first exchange has no transcript, so it would not be listed at all.
		expect(
			await qa.peer.request({ id: "prompt", type: "prompt", sessionId: parkedHandle, message: "park-me" }),
		).toMatchObject({ success: true });
		await settled;
		// Parked on request: a short idle window would also park the loaded session below on a slow machine.
		expect(
			await qa.peer.request({ id: "unload", type: "unload_session", sessionId: parkedHandle, graceful: true }),
		).toMatchObject({ success: true, data: { outcome: "unloaded" } });

		const loadedHandle = await openSession(qa);
		const oneLoaded = {
			total: 1,
			interactive: 1,
			worker: 0,
			retained: 0,
			foreign_attached: 1,
			foreign_retained: 0,
			dormant: 1,
		};
		const status = onlyJsonLine(await runHostCli(qa.sandbox, ["status", "--json", "--include-workers"]));
		expect(status.sessions).toEqual(oneLoaded);
		const rows = status.session_rows as Record<string, unknown>[];
		// The host lists a parked session under a handle of its own, so only the loaded one is known by id.
		expect(rows.map((row) => [row.id === loadedHandle, row.dormant]).sort()).toEqual([
			[false, true],
			[true, false],
		]);
		const refused = await runHostCli(qa.sandbox, ["stop", "--json"]);
		expect(refused.exitCode).toBe(3);
		expect(onlyJsonLine(refused)).toMatchObject({ reason: "sessions_live", sessions: oneLoaded });

		const closed = qa.peer.waitFor(
			(record) => record.type === "session_closed" && record.sessionId === loadedHandle,
			30_000,
		);
		expect(await qa.peer.request({ id: "close", type: "close_session", sessionId: loadedHandle })).toMatchObject({
			success: true,
		});
		await closed;

		const stopped = await runHostCli(qa.sandbox, ["stop", "--json"]);
		expect(stopped.exitCode, stopped.stdout).toBe(0);
		expect(onlyJsonLine(stopped)).toMatchObject({
			action: "stopped",
			pid: qa.pid,
			sessions: { total: 0, retained: 0, foreign_retained: 0, dormant: 1 },
		});
		expect(await waitForPidGone(qa.pid, 30_000)).toBe(true);
	}, 120_000);
});

interface ConnectedDaemon {
	readonly sandbox: HostCliSandbox;
	readonly pid: number;
	readonly peer: JsonlPeer;
}

/** A daemon this suite started, with one session held open by a second connection to it. */
async function occupiedDaemon(label: string): Promise<ConnectedDaemon> {
	const qa = await daemon(label);
	await openSession(qa);
	return qa;
}

/** A daemon this suite started, and a second connection to it. */
async function daemon(label: string): Promise<ConnectedDaemon> {
	const sandbox = await hostCliSandbox(label);
	const model = await startFakeModelServer();
	models.push(model);
	writeRpcModelsJson(sandbox.agentDir, model.origin);
	const result = await runHostCli(sandbox, ["ensure", "--json"]);
	expect(result.exitCode, `${result.stdout}${result.stderr}`).toBe(0);
	const ensured = onlyJsonLine(result);
	const peer = await JsonlPeer.connect(sandbox.socket);
	peers.push(peer);
	return { sandbox, pid: ensured.pid as number, peer };
}

async function openSession(qa: ConnectedDaemon, fields: Readonly<Record<string, unknown>> = {}): Promise<string> {
	return openedSessionId(
		await qa.peer.request({
			id: `open-${randomUUID()}`,
			type: "open_session",
			cwd: qa.sandbox.root,
			provider: MOCK_PROVIDER,
			modelId: MOCK_MODEL,
			...fields,
		}),
	);
}
