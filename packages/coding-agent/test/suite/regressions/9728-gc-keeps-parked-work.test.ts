/**
 * senpi#9728: a killed host leaves the sessions it had loaded in its endpoint's `handover-parked/`, and the next host on
 * the socket reopens those with work. `host gc`, and the pass every ensure schedules, removed the dead endpoint and
 * that record with it, so nothing was reopened. gc now keeps an endpoint for exactly the parks a restore would reopen.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHostDaemonPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { gcHostEndpoints } from "../../../src/modes/rpc/host-gc.ts";
import {
	type HandoverParkedEntry,
	handoverParkedDir,
	recordHandoverParkedSession,
} from "../../../src/modes/rpc/host-handover-parked.ts";
import { PARKED_WORK_HORIZON_MS } from "../../../src/modes/rpc/host-handover-parked-work.ts";
import { HeldAnthropicModel, JsonlPeer, openedSessionId } from "../../helpers/rpc-generation-support.ts";
import {
	type EndpointScratch,
	endpointScratch,
	realHost,
	sweepEndpointScratches,
	tracked,
} from "../../helpers/rpc-host-endpoint-scratch.ts";
import { killEndpointUnclean } from "../../helpers/rpc-host-endpoints.ts";
import { closeServer, deadEndpoint, listeningSocket } from "../../helpers/rpc-host-gc-fixtures.ts";
import { lifecycle, writeSessionFile } from "./7609-park-work-support.ts";

afterEach(sweepEndpointScratches, 180_000);

const ID = "97280000-0000-4000-8000-000000000001";
const RUNNING = lifecycle(ID, 2, { state: "running", runActive: true, epochSealed: false, runId: "run-1" });

/** A dead endpoint with one park: of a session cut in the middle of a run, unless told otherwise. */
async function parked(
	label: string,
	options: {
		readonly records?: Parameters<typeof writeSessionFile>[3];
		readonly entry?: Partial<HandoverParkedEntry>;
	} = {},
) {
	const qa = endpointScratch(label);
	const { dir } = await deadEndpoint(qa.legacy, qa.agentDir);
	const sessionPath = join(qa.sessionDir, "lane.jsonl");
	await writeSessionFile(sessionPath, ID, qa.cwd, options.records ?? [RUNNING]);
	await recordHandoverParkedSession(dir, {
		sessionPath,
		durableSessionId: ID,
		retainOnDisconnect: true,
		live: true,
		...options.entry,
	});
	const [name] = await readdir(handoverParkedDir(dir));
	if (name === undefined) throw new Error("no park was recorded");
	return { qa, dir, sessionPath, record: join(handoverParkedDir(dir), name) };
}

const verdict = async (qa: EndpointScratch) => {
	const { removed, kept } = await gcHostEndpoints(qa.agentDir);
	return { removed: removed.map((entry) => entry.reason), kept: kept.map((entry) => entry.reason) };
};
const KEPT = { removed: [], kept: ["parked_work"] };
const REMOVED = { removed: ["socket_absent"], kept: [] };

describe.skipIf(process.platform === "win32")("gc and the work a killed host left behind", () => {
	describe("a host killed in the middle of a turn", () => {
		let qa: EndpointScratch;
		let dir: string;
		let durableSessionId: string;

		beforeEach(async () => {
			const model = await HeldAnthropicModel.start();
			tracked.models.push(model);
			qa = endpointScratch("gpw", model.origin);
			dir = createHostDaemonPaths({ socket: qa.legacy, agentDir: qa.agentDir }).dir;
			await realHost(qa, qa.legacy);
			const client = await JsonlPeer.connect(qa.legacy);
			tracked.peers.push(client);
			const opened = await client.request({
				id: "open",
				type: "open_session",
				cwd: qa.cwd,
				retain_on_disconnect: true,
			});
			({ durableSessionId } = opened.data as { durableSessionId: string });
			client.send({ id: "p", type: "prompt", sessionId: openedSessionId(opened), message: "work" });
			await model.requested;
			const death = await killEndpointUnclean(qa.legacy, qa.agentDir);
			tracked.internalDirs.push(...death.internalDirs);
		}, 180_000);

		it("keeps its turn through gc and through another host's ensure, and the next host reopens it", async () => {
			expect(await gcHostEndpoints(qa.agentDir)).toEqual({
				removed: [],
				kept: [{ socket: qa.legacy, dir, reason: "parked_work" }],
			});
			// The pass this ensure schedules has finished when `realHost` returns.
			await realHost(qa, qa.shard);
			expect(existsSync(handoverParkedDir(dir))).toBe(true);

			await realHost(qa, qa.legacy);
			const next = await JsonlPeer.connect(qa.legacy);
			tracked.peers.push(next);
			const opened = next.waitFor(
				(record) => record.type === "session_opened" && record.durableSessionId === durableSessionId,
			);
			// The host announces a reopened session once. One reopened before this connection is in the list instead.
			const listed = await next.request({ id: "list", type: "list_sessions" });
			const { sessions } = listed.data as { sessions: { durableSessionId?: string; dormant?: boolean }[] };
			const back = sessions.find((session) => session.durableSessionId === durableSessionId && !session.dormant);
			expect((back ?? (await opened)).durableSessionId).toBe(durableSessionId);
		});
	});

	it.each([
		["whose turn had ended", { records: [lifecycle(ID, 2)] }],
		["its host had already put away", { entry: { live: undefined } }],
		["whose task is over", { entry: { sessionContext: { task_status: "completed" } } }],
	] as const)("still removes an endpoint whose only park is one %s", async (_what, options) => {
		const { qa } = await parked("gpi", options);
		expect(await verdict(qa)).toEqual(REMOVED);
	});

	it("keeps an endpoint for a park it cannot read", async () => {
		const { qa, record } = await parked("gpu");
		await writeFile(record, "{ torn");
		expect(await verdict(qa)).toEqual(KEPT);
	});

	it.each([
		["keeps an endpoint for a fresh record that cannot be opened", 0, KEPT],
		["removes an endpoint whose record cannot be opened and is 35 days old", 35, REMOVED],
	] as const)("%s", async (_what, days, expected) => {
		const { qa, record } = await parked("gpo");
		// A directory in the record's place: its time can be read, its text cannot, on every system and for root too.
		await rm(record);
		await mkdir(record);
		const written = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
		await utimes(record, written, written);
		expect(await verdict(qa)).toEqual(expected);
	});

	it("keeps work for the horizon after the session last wrote, however old its record is", async () => {
		const { qa, record, sessionPath } = await parked("gph");
		const expired = new Date(Date.now() - PARKED_WORK_HORIZON_MS - 60_000);
		await utimes(record, expired, expired);
		expect(await verdict(qa)).toEqual(KEPT);
		await utimes(sessionPath, expired, expired);
		expect(await verdict(qa)).toEqual(REMOVED);
	});

	it("leaves an endpoint alone when a host binds its socket while gc reads the parks", async () => {
		const { qa, record } = await parked("gpr", { records: [lifecycle(ID, 2)] });
		const servers: Awaited<ReturnType<typeof listeningSocket>>[] = [];
		try {
			const { removed, kept } = await gcHostEndpoints(qa.agentDir, {
				_test: { afterParkedWorkRead: async (socket) => void servers.push(await listeningSocket(socket)) },
			});
			expect({ removed, kept: kept.map((entry) => entry.reason) }).toEqual({ removed: [], kept: ["reachable"] });
			expect(existsSync(record)).toBe(true);
		} finally {
			for (const server of servers) await closeServer(server);
		}
	});
});
