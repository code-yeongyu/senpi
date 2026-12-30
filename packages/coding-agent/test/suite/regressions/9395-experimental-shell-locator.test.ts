import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-agent-core";
import { NodeExecutionEnv as PublishedExecutionEnv } from "@earendil-works/pi-agent-core/harness/env/nodejs";
import { bundledShellBlockedHint, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import { BUNDLED_DIR, bundledShellIn } from "../../../../agent/test/harness/shell-resolve-model.ts";
import { ModelRuntime } from "../../../src/core/model-runtime.ts";
import { openMicro } from "../../../src/experimental/micro/runtime.ts";
import { runServer } from "../../../src/experimental/mini/server/run.ts";
import { Sessions } from "../../../src/experimental/mini/shared/protocol.ts";
import { createPeer } from "../../../src/experimental/mini/shared/rpc.ts";
import { type Connection, jsonConnection } from "../../../src/experimental/mini/shared/transport.ts";
import { runSessionWorker } from "../../../src/experimental/mini/worker/run.ts";
import { startServer } from "../../../src/experimental/server.ts";
import {
	runSessionWorkerProcess,
	SESSION_WORKER_CONTROL_ADDRESS_ENV,
	SESSION_WORKER_CONTROL_TOKEN_ENV,
	SESSION_WORKER_PEER_ID_ENV,
	SESSION_WORKER_SESSION_KEY_ENV,
} from "../../../src/experimental/session-worker.ts";
import * as bundledShell from "../../../src/utils/bundled-shell.ts";
import { createExperimentalSessions } from "../../experimental-session-support.ts";

// senpi#9395: NodeExecutionEnv finds no bundled Windows shell unless its host passes the locator. Each host here runs its
// real startup until it first uses the environment it built, which then has to report what the locator reported.
const STOP = "stop at the first use of the execution environment";
const platform = Object.getOwnPropertyDescriptor(process, "platform");
let directory: string;
let control: Server | undefined;

beforeEach(() => {
	// `<directory>/control-<uuid>.sock` must stay inside the 104-byte sun_path limit, whatever TMPDIR is.
	directory = makeTempDir("/tmp/9395-");
	vi.spyOn(bundledShell, "locateBundledWindowsShell").mockResolvedValue(bundledShellIn("corrupt"));
});
afterEach(() => {
	if (platform) Object.defineProperty(process, "platform", platform);
	control?.close();
	control = undefined;
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const stop = () => {
	throw new Error(STOP);
};

/** The one environment `start` built. The mini server loads the package's own entry, a second copy of the class. */
async function builtBy(start: () => Promise<unknown>): Promise<NodeExecutionEnv> {
	const uses = [NodeExecutionEnv, PublishedExecutionEnv].flatMap(({ prototype }) => [
		vi.spyOn(prototype, "absolutePath").mockImplementation(stop),
		vi.spyOn(prototype, "exists").mockImplementation(stop),
		vi.spyOn(prototype, "cleanup"),
	]);
	await expect(start()).rejects.toThrow(STOP);
	const [env, ...others] = new Set(uses.flatMap(({ mock }) => mock.contexts));
	expect(others).toEqual([]);
	if (env instanceof NodeExecutionEnv || env instanceof PublishedExecutionEnv) return env;
	throw new Error("the host used no execution environment");
}

function connectionPair(): [Connection, Connection] {
	const [up, down] = [new PassThrough(), new PassThrough()];
	return [jsonConnection(down, up, () => up.end()), jsonConnection(up, down, () => down.end())];
}

/** Stands in for the coordinator process: accepts connections and registers the first peer that asks. */
async function listenAsCoordinator(path: string): Promise<void> {
	const server = createServer((socket) => {
		socket.on("error", () => {});
		socket.once("data", () => socket.write(`${JSON.stringify({ type: "peer_registered", peerId: "peer" })}\n`));
	});
	control = server;
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, resolve);
	});
}

const sites: Record<string, () => Promise<NodeExecutionEnv>> = {
	"experimental/server.ts": async () => {
		const serverId = randomUUID();
		await listenAsCoordinator(join(directory, `control-${serverId}.sock`));
		return builtBy(() => startServer({ directory, serverId, sessionDir: join(directory, "sessions") }));
	},
	"experimental/session-worker.ts": async () => {
		const [metadata] = await createExperimentalSessions(directory, [randomUUID()], directory);
		const address = join(directory, "control.sock");
		await listenAsCoordinator(address);
		vi.stubEnv(SESSION_WORKER_CONTROL_ADDRESS_ENV, address);
		vi.stubEnv(SESSION_WORKER_CONTROL_TOKEN_ENV, "token");
		vi.stubEnv(SESSION_WORKER_SESSION_KEY_ENV, "a2V5");
		vi.stubEnv(SESSION_WORKER_PEER_ID_ENV, "peer");
		const options = JSON.stringify({ sessionDir: directory, metadata, pluginManifestPaths: [] });
		return builtBy(() => runSessionWorkerProcess([options]));
	},
	"experimental/micro/runtime.ts": () => {
		vi.spyOn(ModelRuntime, "create").mockResolvedValue({ getModel: stop } as unknown as ModelRuntime);
		return builtBy(() => openMicro({ cwd: directory }));
	},
	"experimental/mini/server/run.ts": async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const [client, server] = connectionPair();
		const running = runServer({
			sessionsRoot: directory,
			transport: {
				async listen(onConnection) {
					onConnection(server);
					return { close: async () => {} };
				},
				connect: async () => client,
			},
		});
		const env = await builtBy(() => createPeer(client).use(Sessions).list());
		client.close();
		server.close();
		await vi.runAllTimersAsync();
		await running;
		return env;
	},
	"experimental/mini/worker/run.ts": () => {
		const faux = registerFauxProvider();
		faux.unregister();
		const runtime = { getAvailableSnapshot: () => [faux.getModel()] };
		vi.spyOn(ModelRuntime, "create").mockResolvedValue(runtime as unknown as ModelRuntime);
		return builtBy(() => runSessionWorker({ sessionsRoot: directory, cwd: directory }));
	},
};

// The experimental hosts use POSIX sockets and user ids, so they start on Linux and macOS only.
it.skipIf(process.platform === "win32").each(Object.entries(sites))(
	"%s gives its execution environment the bundled shell locator",
	async (_site, build) => {
		const env = await build();
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		vi.stubEnv("SENPI_WINDOWS_SHELL", "bundled");
		const result = await env.exec("echo x", undefined, BACKGROUND_CONTEXT);
		expect(result).toMatchObject({
			ok: false,
			error: {
				code: "shell_unavailable",
				message: expect.stringContaining(bundledShellBlockedHint(join(BUNDLED_DIR, "bash.exe"))),
			},
		});
	},
);
