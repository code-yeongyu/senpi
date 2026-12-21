import { appendFile, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { aroundEach, beforeEach, expect, it, vi } from "vitest";
import { createTerminalManifestStore } from "../../../src/core/extensions/builtin/terminal/terminal-manifest.ts";
import { createHostDaemonPaths, ensureHost } from "../../../src/modes/rpc/host-ensure.ts";
import { readHandoverParkedSession } from "../../../src/modes/rpc/host-handover-parked.ts";
import { stopAllHosts } from "../../../src/modes/rpc/host-stop.ts";
import { type FakeModelServer, startFakeModelServer } from "../../helpers/rpc-fake-model.ts";
import {
	GENERATION_HOST_ARGS,
	generationEnv,
	type GenerationScratch,
	generationScratch,
	JsonlPeer,
	openedSessionId,
	supervisorLaunch,
	waitForPidGone,
} from "../../helpers/rpc-generation-support.ts";
import { writeRpcModelsJson } from "../../helpers/rpc-hermetic.ts";

// senpi#3114: a suspended monitor is restorable, but only a retained session should be reopened.
// Use separate files so a delivery from the surviving worker cannot be mistaken for the cancelled one.
const files = ["cancelled.txt", "survivor.txt"] as const;

async function start(qa: GenerationScratch) {
	const host = await ensureHost({
		socket: qa.socket,
		agentDir: qa.agentDir,
		hostArgs: [...GENERATION_HOST_ARGS],
		env: generationEnv(qa),
		_test: { launch: supervisorLaunch },
	});
	try {
		expect(host.reused).toBe(false);
		return { pid: host.pid, peer: await JsonlPeer.connect(qa.socket) };
	} finally {
		host.release();
	}
}

async function stop(qa: GenerationScratch) {
	const result = await stopAllHosts({ socket: qa.socket, agentDir: qa.agentDir, force: true, immediate: true });
	if (result.action === "refuse") throw new Error(`worker host teardown refused: ${result.reason}`);
	expect(result.unproven).toEqual([]);
	for (const { pid } of result.stopped) expect(await waitForPidGone(pid, 20_000)).toBe(true);
	return result.stopped.map(({ pid }) => pid);
}

async function arm(qa: GenerationScratch, peer: JsonlPeer, file: string) {
	const path = join(qa.cwd, file);
	await writeFile(path, "initial\n");
	const sessionPath = join(qa.sessionDir, `${file}.jsonl`);
	const opened = await peer.request({
		id: `open-${file}`,
		type: "open_session",
		kind: "worker",
		spawnedBy: { parentSessionId: "parent", rootSessionId: "parent", taskId: file },
		context: { role: "child", task_id: file },
		permissionPreset: "full-access",
		cwd: qa.cwd,
		sessionPath,
		retain_on_disconnect: true,
		auto_title: false,
	});
	const sessionId = openedSessionId(opened);
	const durableId = (opened.data as { durableSessionId?: unknown }).durableSessionId;
	if (typeof durableId !== "string") throw new Error("child has no durable session id");
	const manifest = createTerminalManifestStore({ getSessionDir: () => qa.sessionDir, getSessionId: () => durableId });
	const [tool, , response] = await Promise.all([
		peer.waitFor((event) => event.type === "tool_execution_end" && event.sessionId === sessionId),
		peer.waitFor((event) => event.type === "agent_end" && event.sessionId === sessionId),
		peer.request({ id: `start-${file}`, type: "prompt", sessionId, message: `watch ${file}` }),
	]);
	expect(response.success).toBe(true);
	expect(tool).toMatchObject({ toolName: "monitor", isError: false });
	expect((await manifest.read())?.monitors).toMatchObject([{ description: file, persistent: true, suspended: false }]);
	return { path, sessionId, sessionPath, manifest };
}

let qa: GenerationScratch;
let model: FakeModelServer;
let host: Awaited<ReturnType<typeof start>>;
let cancelled: Awaited<ReturnType<typeof arm>>;
let survivor: Awaited<ReturnType<typeof arm>>;

aroundEach(async (run) => {
	qa = generationScratch("watch");

	const pending = new Set(files);
	model = await startFakeModelServer({
		firstTool: (request) => {
			const file = files.find((name) => request.text.includes(`watch ${name}`));
			if (!file || !pending.delete(file)) return undefined;
			return {
				name: "monitor",
				input: { path: join(qa.cwd, file), event: "modify", description: file, persistent: true },
			};
		},
	});
	try {
		writeRpcModelsJson(qa.agentDir, model.origin);
		await writeFile(join(qa.agentDir, "settings.json"), JSON.stringify({ disabledBuiltinExtensions: ["codemode"] }));
		host = await start(qa);
		await run();
	} finally {
		host?.peer.destroy();
		try {
			await stop(qa);
		} finally {
			await model.close();
		}
		await rm(qa.root, { recursive: true, force: true, maxRetries: 10 });
	}
}, 30_000);

beforeEach(async () => {
	[cancelled, survivor] = await Promise.all([arm(qa, host.peer, files[0]), arm(qa, host.peer, files[1])]);
}, 30_000);

it("restarts the surviving worker's monitor but not its cancelled sibling's", async () => {
	const { dir } = createHostDaemonPaths({ socket: qa.socket, agentDir: qa.agentDir });
	for (const worker of [cancelled, survivor]) {
		expect((await readHandoverParkedSession(dir, worker.sessionPath))?.live).toBe(true);
	}
	// The parent ends only its child: abort the turn, then close its last attachment.
	for (const type of ["abort", "close_session"]) {
		const result = await host.peer.request({ id: type, type, sessionId: cancelled.sessionId });
		expect(result.success).toBe(true);
	}
	const transcript = await readFile(cancelled.sessionPath, "utf8");
	const previous = host.pid;
	host.peer.destroy();
	expect(await stop(qa)).toEqual([previous]);
	expect((await survivor.manifest.read())?.monitors).toMatchObject([{ suspended: true }]);
	host = await start(qa);
	expect(host.pid).not.toBe(previous);

	// The endpoint can answer before the detached restore finishes. Wait for the live file watch.
	await vi.waitFor(
		async () => {
			expect((await survivor.manifest.read())?.monitors).toMatchObject([{ suspended: false }]);
		},
		{ timeout: 15_000 },
	);
	const prior = model.requests.length;
	const delivered = model.waitForRequest(
		(request, index) => index >= prior && request.text.includes(`modify ${survivor.path}`),
		15_000,
	);
	await Promise.all([delivered, appendFile(cancelled.path, "change\n"), appendFile(survivor.path, "change\n")]);
	const listed = await host.peer.request({ id: "after", type: "list_sessions", include_workers: true });
	expect(listed).toMatchObject({ success: true, data: { sessions: [{ sessionPath: survivor.sessionPath }] } });
	expect(await readHandoverParkedSession(dir, cancelled.sessionPath)).toBeUndefined();
	expect((await cancelled.manifest.read())?.monitors.some((entry) => !entry.suspended)).not.toBe(true);
	expect(await readFile(cancelled.sessionPath, "utf8")).toBe(transcript);
	expect(model.requests.slice(prior).some((request) => request.text.includes(files[0]))).toBe(false);
});
