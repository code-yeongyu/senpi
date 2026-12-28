/**
 * senpi#9943: a draining predecessor still holding a parked session is family, not a standalone terminal:
 * the successor keeps the park and retries until the predecessor lets go. A real standalone holder still
 * wins, and a reused pid is not family.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDefaultSessionDir } from "../../../src/core/session-manager.ts";
import { createHostDaemonPaths, generationPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import {
	readHandoverParkedSessions,
	recordHandoverParkedSession,
	type HandoverParkedEntry,
} from "../../../src/modes/rpc/host-handover-parked.ts";
import { reopenHandoverParkedSessions } from "../../../src/modes/rpc/host-handover-reopen.ts";
import { reservationFile } from "../../../src/modes/rpc/host-reservations.ts";
import { RpcSessionRegistryError } from "../../../src/modes/rpc/session-registry-types.ts";
import { readProcessStartTime } from "../../../src/utils/process-identity.ts";
import {
	cleanupIssue2184,
	isolateAgentDir,
	SESSION_ID,
	spawnModuleChild,
	srcUrl,
	tempDir,
	writeSession,
	type ModuleChild,
} from "./issue-2184-support.ts";

beforeEach(isolateAgentDir);
afterEach(cleanupIssue2184);

function scene() {
	const root = tempDir("senpi-9943-");
	const agentDir = join(root, "agent");
	const cwd = join(root, "repo");
	mkdirSync(cwd, { recursive: true });
	const sessionPath = writeSession(getDefaultSessionDir(cwd), cwd);
	const socket = join(root, "rpc.sock");
	const paths = createHostDaemonPaths({ socket, agentDir });
	mkdirSync(paths.dir, { recursive: true });
	const parks = async () => (await readHandoverParkedSessions(paths.dir)).map((entry) => entry.sessionPath);
	const park = () =>
		recordHandoverParkedSession(paths.dir, {
			sessionPath,
			retainOnDisconnect: true,
			cwd,
			durableSessionId: SESSION_ID,
			live: true,
		});
	return { agentDir, cwd, sessionPath, socket, paths, parks, park };
}

async function holdingChild(sessionPath: string, cwd: string): Promise<ModuleChild> {
	const holder = spawnModuleChild(
		[
			`const { holdSessionFile } = await import(${JSON.stringify(srcUrl("core/session-holders.ts"))});`,
			`const hold = await holdSessionFile(${JSON.stringify(sessionPath)}, ${JSON.stringify(SESSION_ID)}, { cwd: ${JSON.stringify(cwd)}, expectExisting: true });`,
			'process.stdout.write("HELD\\n");',
			'process.stdin.on("data", () => { hold.release(); process.stdout.write("RELEASED\\n", () => process.exit(0)); });',
		].join("\n"),
	);
	await holder.line("HELD");
	return holder;
}

async function releaseHolder(holder: ModuleChild): Promise<void> {
	holder.send("release\n");
	await holder.line("RELEASED");
	await holder.exit();
}

async function markPredecessor(
	paths: ReturnType<typeof createHostDaemonPaths>,
	sessionPath: string,
	pid: number,
	startTime?: string,
): Promise<void> {
	const processStartTime = startTime ?? (await readProcessStartTime(pid));
	if (processStartTime === undefined) throw new Error(`no start time for ${pid}`);
	const generation = generationPaths(paths, "predecessor");
	mkdirSync(generation.dir, { recursive: true });
	mkdirSync(paths.reservationsDir, { recursive: true });
	writeFileSync(generation.childPidFile, JSON.stringify({ pid, processStartTime, osStart: null }));
	writeFileSync(
		reservationFile(paths.reservationsDir, sessionPath),
		JSON.stringify({
			instanceId: "predecessor",
			pid,
			processStartTime,
			sessionPath,
			attached: false,
			strict_transfer: true,
		}),
	);
}

describe("senpi#9943 a family holder is not a standalone terminal", () => {
	it("keeps the park while the predecessor holds the session, then opens once it lets go", async () => {
		const { agentDir, cwd, sessionPath, socket, paths, parks, park } = scene();
		const holder = await holdingChild(sessionPath, cwd);
		await markPredecessor(paths, sessionPath, holder.child.pid as number);
		await park();
		const opened: string[] = [];
		let heldOnce = false;
		const open = async (entry: HandoverParkedEntry): Promise<void> => {
			if (!heldOnce) {
				heldOnce = true;
				throw new RpcSessionRegistryError("session_path_in_use");
			}
			opened.push(entry.sessionPath);
		};
		let checks = 0;
		const twoChecks = { hostInstance: "successor", shouldReopen: () => checks++ < 2 };

		await reopenHandoverParkedSessions(open, agentDir, socket, twoChecks);
		expect(opened).toEqual([]);
		expect(await parks()).toEqual([sessionPath]);

		await releaseHolder(holder);
		checks = 0;
		await reopenHandoverParkedSessions(open, agentDir, socket, twoChecks);
		expect(opened).toEqual([sessionPath]);
		expect(await parks()).toEqual([]);
	});

	it("continues a session with unfinished work after the family holder lets go", async () => {
		const { agentDir, cwd, sessionPath, socket, paths, parks, park } = scene();
		const holder = await holdingChild(sessionPath, cwd);
		await markPredecessor(paths, sessionPath, holder.child.pid as number);
		await park();
		const reopened: HandoverParkedEntry[] = [];
		let attempts = 0;
		const open = async (entry: HandoverParkedEntry): Promise<void> => {
			attempts += 1;
			if (attempts === 1) throw new RpcSessionRegistryError("session_path_in_use");
			reopened.push(entry);
		};
		let checks = 0;
		const twoChecks = { hostInstance: "successor", shouldReopen: () => checks++ < 2 };

		await reopenHandoverParkedSessions(open, agentDir, socket, twoChecks);
		expect(await parks()).toEqual([sessionPath]);

		await releaseHolder(holder);
		checks = 0;
		await reopenHandoverParkedSessions(open, agentDir, socket, twoChecks);
		expect(reopened).toEqual([expect.objectContaining({ sessionPath, live: true, durableSessionId: SESSION_ID })]);
		expect(await parks()).toEqual([]);
	});

	it("still lets a live standalone terminal hold the session and drops its park", async () => {
		const { agentDir, cwd, sessionPath, socket, parks, park } = scene();
		const holder = await holdingChild(sessionPath, cwd);
		await park();
		const opened: string[] = [];
		let passes = 0;

		await reopenHandoverParkedSessions(
			async (entry) => {
				opened.push(entry.sessionPath);
			},
			agentDir,
			socket,
			{ hostInstance: "successor", shouldReopen: () => passes++ === 0 },
		);

		expect(opened).toEqual([]);
		expect(await parks()).toEqual([]);
		await releaseHolder(holder);
	});

	it("does not count a reused pid as family", async () => {
		const { agentDir, cwd, sessionPath, socket, paths, parks, park } = scene();
		const holder = await holdingChild(sessionPath, cwd);
		await markPredecessor(paths, sessionPath, holder.child.pid as number, "Mon Jan  1 00:00:00 2020 UTC");
		await park();
		const opened: string[] = [];
		let passes = 0;

		await reopenHandoverParkedSessions(
			async (entry) => {
				opened.push(entry.sessionPath);
			},
			agentDir,
			socket,
			{ hostInstance: "successor", shouldReopen: () => passes++ === 0 },
		);

		expect(opened).toEqual([]);
		expect(await parks()).toEqual([]);
		await releaseHolder(holder);
	});
});
