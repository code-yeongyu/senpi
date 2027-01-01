import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { startFakeModelServer, type FakeModelServer } from "../../helpers/rpc-fake-model.ts";
import { MOCK_MODEL, MOCK_PROVIDER, writeRpcModelsJson } from "../../helpers/rpc-hermetic.ts";
import type { RecordValue } from "../../helpers/rpc-jsonl-peer.ts";
import {
	connectPeer,
	messageText,
	openedSessionId,
	scratch,
	spawnRpc,
	waitForStderr,
} from "../../helpers/rpc-socket-host-support.ts";

export const END_IDLE = "End it there and resume here";
export const END_BUSY = "End it there and resume here (stops the running turn)";

export const isAssistantEnd = (model: string) => (value: RecordValue) => {
	const message = value.message as { role?: unknown; model?: unknown } | undefined;
	return value.type === "message_end" && message?.role === "assistant" && message.model === model;
};
export const isUserEnd = (text: string) => (value: RecordValue) =>
	value.type === "message_end" &&
	(value.message as { role?: unknown } | undefined)?.role === "user" &&
	messageText(value.message) === text;

export interface HostHarnessOptions {
	readonly holdBusy?: boolean;
}

export interface HostHarness {
	readonly qa: ReturnType<typeof scratch>;
	readonly host: ChildProcessWithoutNullStreams;
	readonly desktop: Awaited<ReturnType<typeof connectPeer>>;
	readonly fake: FakeModelServer;
	readonly otherId: string;
	readonly targetId: string;
	readonly targetFile: string;
	readonly durableId: string;
	readonly cleanup: () => Promise<void>;
}

export async function hostSessionHarness(options: HostHarnessOptions = {}): Promise<HostHarness> {
	const qa = scratch("resume-takeback");
	const fake = await startFakeModelServer(options.holdBusy === true ? { holdOnLastMessage: "hold-target" } : {});
	writeRpcModelsJson(qa.agentDir, fake.origin, [MOCK_MODEL]);
	const host = spawnRpc(
		["--mode", "rpc", "--listen", `unix://${qa.socketPath}`, "--provider", MOCK_PROVIDER, "--model", MOCK_MODEL],
		qa,
	);
	await waitForStderr(host, `senpi rpc listening on unix://${qa.socketPath}`);
	const keyRoot = process.env.SENPI_RPC_KEY_ROOT;
	process.env.SENPI_RPC_KEY_ROOT = qa.agentDir;
	const desktop = await connectPeer(qa.socketPath);
	try {
		const opened = await desktop.peer.request({
			id: "open-target",
			type: "open_session",
			cwd: qa.cwd,
			retain_on_disconnect: true,
		});
		const targetId = openedSessionId(opened);
		const seed = desktop.peer.waitFor(isAssistantEnd(MOCK_MODEL), 30_000);
		await desktop.peer.request({ id: "seed-target", type: "prompt", sessionId: targetId, message: "say unique-1" });
		await seed;
		const state = await desktop.peer.request({ id: "state-target", type: "get_state", sessionId: targetId });
		const data = state.data as { sessionFile?: unknown; sessionId?: unknown };
		const targetFile = String(data.sessionFile);
		const durableId = String(data.sessionId);

		const other = await desktop.peer.request({
			id: "open-other",
			type: "open_session",
			cwd: qa.cwd,
			retain_on_disconnect: true,
		});
		const otherId = openedSessionId(other);
		const otherSeed = desktop.peer.waitFor(isAssistantEnd(MOCK_MODEL), 30_000);
		await desktop.peer.request({ id: "seed-other", type: "prompt", sessionId: otherId, message: "say unique-2" });
		await otherSeed;

		if (options.holdBusy === true) {
			await desktop.peer.request({
				id: "hold-target",
				type: "prompt",
				sessionId: targetId,
				message: "hold-target",
				clientMessageId: randomUUID(),
			});
			await fake.waitForRequest((request) => request.latest.includes("hold-target"), 30_000);
			const queued = await desktop.peer.request({
				id: "queue-message",
				type: "follow_up",
				sessionId: targetId,
				message: "QUEUED TEXT",
				clientMessageId: randomUUID(),
			});
			expect(queued.success).toBe(true);
		}
		const cleanup = async () => {
			fake.releaseHeld();
			desktop.socket.destroy();
			await fake.close();
			if (keyRoot === undefined) delete process.env.SENPI_RPC_KEY_ROOT;
			else process.env.SENPI_RPC_KEY_ROOT = keyRoot;
		};
		return { qa, host, desktop, fake, otherId, targetId, targetFile, durableId, cleanup };
	} catch (error) {
		fake.releaseHeld();
		desktop.socket.destroy();
		await fake.close();
		if (keyRoot === undefined) delete process.env.SENPI_RPC_KEY_ROOT;
		else process.env.SENPI_RPC_KEY_ROOT = keyRoot;
		throw error;
	}
}

export async function writeSyntheticSession(file: string, cwd: string): Promise<string> {
	const id = randomUUID();
	await writeFile(
		file,
		`${JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: new Date(0).toISOString() })}\n`,
	);
	return id;
}

export interface HostHolderProcess {
	readonly pid: number;
	readonly dispose: () => Promise<void>;
}

export async function startHostHolder(
	sessionFile: string,
	sessionId: string,
	socket: string,
	instance: string,
): Promise<HostHolderProcess> {
	const fixture = fileURLToPath(new URL("./9979-host-holder-fixture.mjs", import.meta.url));
	const root = dirname(sessionFile);
	const child = spawn(process.execPath, [fixture, sessionFile, sessionId, socket, instance], {
		cwd: fileURLToPath(new URL("../../../", import.meta.url)),
		env: {
			PATH: process.env.PATH,
			HOME: root,
			TMPDIR: root,
			TEMP: root,
			TMP: root,
			SENPI_CODING_AGENT_DIR: join(sessionFile, "..", "agent"),
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	const exited = once(child, "exit");
	let stderr = "";
	child.stderr.on("data", (chunk: Buffer) => {
		stderr = (stderr + chunk.toString()).slice(-2000);
	});
	const [chunk] = await Promise.race([
		once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) }),
		exited.then(([code, signal]) => {
			throw new Error(`holder exited before publication: code=${code} signal=${signal}; ${stderr}`);
		}),
	]);
	if (String(chunk).trim() !== "HELD") throw new Error(`holder did not publish: ${String(chunk)} ${stderr}`);
	return {
		pid: child.pid ?? 0,
		dispose: async () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			child.kill();
			await exited;
		},
	};
}
