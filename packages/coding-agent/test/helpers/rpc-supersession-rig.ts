import { realpathSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { ensureHost } from "../../src/modes/rpc/host-ensure.ts";
import { handoffHost } from "../../src/modes/rpc/host-handoff.ts";
import { stopHost } from "../../src/modes/rpc/host-stop.ts";
import {
	GENERATION_HOST_ARGS,
	generationEnv,
	generationScratch,
	type HeldAnthropicModel,
	JsonlPeer,
	openedSessionId,
	reapProcessesUnder,
	supervisorLaunch,
} from "./rpc-generation-support.ts";
import { writeRpcModelsJson } from "./rpc-hermetic.ts";
import { probeSandboxHost } from "./rpc-sandbox-host.ts";

export async function startSupersessionRig(
	cleanups: Array<() => Promise<void>>,
	options: {
		held?: HeldAnthropicModel;
		monitor?: boolean;
		controlledGraceMs?: number;
		runtime?: string;
		corkPark?: boolean;
	} = {},
) {
	const qa = generationScratch("announce");
	const peers: JsonlPeer[] = [];
	cleanups.push(async () => {
		for (const peer of peers) peer.destroy();
		await reapProcessesUnder(qa.root);
		if (options.held) {
			options.held.release();
			await options.held.close();
		}
		await rm(qa.root, { recursive: true, force: true });
	});
	writeRpcModelsJson(qa.agentDir, options.held?.origin ?? "http://127.0.0.1:1");
	const hostArgs: string[] = [...GENERATION_HOST_ARGS, "--session-runtime", options.runtime ?? "in-process"];
	if (options.corkPark) {
		// Only in this fixture's host process: hold the small terminal write below the high-water mark.
		const extension = join(qa.root, "cork-park.ts");
		await writeFile(
			extension,
			`import { writeFileSync } from "node:fs";
		 import { Duplex } from "node:stream";
		 export default function () {
			const write = Duplex.prototype.write;
			Duplex.prototype.write = function (chunk, ...args) {
				if (typeof chunk === "string" && chunk.includes('"reason":"handoff_parked"')) {
					this.cork();
					writeFileSync(${JSON.stringify(join(qa.root, "park-buffered"))}, "1");
					setImmediate(() => this.uncork());
				}
				return write.call(this, chunk, ...args);
			};
		}`,
		);
		hostArgs.push("--extension", extension);
	}
	if (options.monitor) {
		const extension = join(qa.root, "monitor.ts");
		await writeFile(
			extension,
			`import { writeFileSync } from "node:fs";
		 export default function (pi) {
			pi.on("session_start", () => {
				pi.events.emit("wake_source_state", { source: "handoff-test-monitor", activeCount: 1 });
				writeFileSync(${JSON.stringify(join(qa.root, "monitor-ready"))}, "1");
			});
		}`,
		);
		hostArgs.push("--extension", extension);
	}
	const env = { ...generationEnv(qa), SENPI_RPC_HANDOFF_GRACE_MS: String(options.controlledGraceMs ?? 600_000) };
	const clockSocket = join(qa.root, "clock.sock");
	const launchSupervisor = (args: readonly string[]) => {
		if (options.controlledGraceMs === undefined) return supervisorLaunch(args);
		return {
			command: process.execPath,
			args: [join(import.meta.dirname, "../fixtures/rpc-drain-clock.ts"), clockSocket, ...args],
			reportsStartup: true as const,
		};
	};
	const launch = {
		socket: qa.socket,
		agentDir: qa.agentDir,
		hostArgs,
		env,
		_test: { readinessTimeoutMs: 60_000, launch: launchSupervisor },
	};
	const host = await ensureHost({ ...launch, policy: { idleExitMs: 600_000 } });
	const identity = await probeSandboxHost(qa);
	const connect = async () => {
		const peer = await JsonlPeer.connect(qa.socket);
		peers.push(peer);
		// #4813: the public socket's connect event precedes the supervisor's private hop.
		// Wait for the host to register this peer before a drain can race its admission.
		expect(await peer.request({ id: "connected", type: "get_protocol_info", observe: true })).toMatchObject({
			success: true,
		});
		return peer;
	};
	const client = await connect();
	const sessionPath = join(qa.sessionDir, "session.jsonl");
	// The host reserves and reports session files by CANONICAL path, so on macOS a scratch dir under
	// /var/... comes back as /private/var/.... Open with the raw path (that canonicalization is part
	// of what these tests cover) and compare terminal records against the canonical one.
	const canonicalSessionPath = join(realpathSync(qa.sessionDir), "session.jsonl");
	const sessionId = openedSessionId(
		await client.request({ id: "open", type: "open_session", cwd: qa.cwd, sessionPath }),
	);
	if (options.monitor) expect(await readFile(join(qa.root, "monitor-ready"), "utf8")).toBe("1");
	return {
		qa,
		clockSocket,
		host,
		identity,
		client,
		sessionId,
		sessionPath,
		canonicalSessionPath,
		connect,
		takeover: () => handoffHost(launch),
		release: () => options.held?.release(),
		// The drain request: a bare SIGUSR1 no longer drains a generation (senpi#7044).
		drain: async () =>
			expect(await stopHost({ socket: qa.socket, agentDir: qa.agentDir, drain: true })).toMatchObject({
				action: "drained",
			}),
	};
}
