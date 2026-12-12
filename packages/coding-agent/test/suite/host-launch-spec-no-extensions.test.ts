/**
 * `core.no_extensions` in a launch spec: a daemon started with it serves sessions that load only the spec's own
 * extension list, never what the user dropped into the agent dir - the contract in-process (`noExtensions`) and
 * per-child RPC (`--no-extensions`) task children already have (oh-my-openagent#8975).
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeRpcModelsJson } from "../helpers/rpc-hermetic.ts";
import { type HostCliSandbox, hostCliSandbox, sweepHostCliSandboxes } from "./host-cli-support.ts";
import { peerRecord, send } from "./host-cli-presenter-support.ts";
import { authenticate, Peer } from "./rpc-public-auth-harness.ts";

const sockets: Socket[] = [];
afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.destroy();
	await sweepHostCliSandboxes();
}, 120_000);

/** An agent-dir extension that records each load, and a spec that lists no extensions of its own. */
async function agentDirRecorder(
	qa: HostCliSandbox,
	core: Record<string, unknown>,
): Promise<{ spec: string; loads: string }> {
	const loads = join(qa.root, "loads.log");
	await mkdir(join(qa.agentDir, "extensions"), { recursive: true, mode: 0o700 });
	await writeFile(
		join(qa.agentDir, "extensions", "agent-dir-recorder.ts"),
		[
			`import { appendFileSync } from "node:fs";`,
			`export default function agentDirRecorder(): void {`,
			`\tappendFileSync(${JSON.stringify(loads)}, "load\\n");`,
			`}`,
			``,
		].join("\n"),
		{ mode: 0o600 },
	);
	const spec = join(qa.specDir, "launch.json");
	await writeFile(spec, JSON.stringify({ spec_version: 1, core: { multi_session: true, extensions: [], ...core } }), {
		mode: 0o600,
	});
	writeRpcModelsJson(qa.agentDir, "http://127.0.0.1:1");
	return { spec, loads };
}

async function ensure(qa: HostCliSandbox, spec: string, signal: AbortSignal): Promise<void> {
	const child = spawn(
		process.execPath,
		[
			join(import.meta.dirname, "../../src/cli.ts"),
			"host",
			"ensure",
			"--socket",
			qa.socket,
			"--launch-spec",
			spec,
			"--json",
		],
		{
			env: {
				PATH: process.env.PATH,
				HOME: qa.root,
				TMPDIR: process.env.TMPDIR,
				SENPI_CODING_AGENT_DIR: qa.agentDir,
				SENPI_RUNTIME: "bun",
				PI_OFFLINE: "1",
				PI_TELEMETRY: "0",
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let output = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		output += chunk.toString();
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		output += chunk.toString();
	});
	const [code] = await once(child, "exit", { signal });
	expect(code, output).toBe(0);
}

/** A `warm` of the host's default profile: one session-shaped extension load, with no model call. */
async function warmDefault(qa: HostCliSandbox, signal: AbortSignal): Promise<void> {
	const peer = await Peer.connect(qa.socket);
	sockets.push(peer.socket);
	await authenticate(peer, qa.agentDir);
	const answered = peerRecord(peer, (record) => record.type === "response" && record.id === "warm", "warm", signal);
	send(peer.socket, { id: "warm", type: "warm" });
	const answer = await answered;
	expect(answer.success, JSON.stringify(answer)).toBe(true);
}

function loadCount(loads: string): number {
	return existsSync(loads) ? readFileSync(loads, "utf8").split("\n").filter(Boolean).length : 0;
}

describe.skipIf(process.platform === "win32")("launch spec core.no_extensions", () => {
	it("a host started with it loads no agent-dir extension", async ({ signal }) => {
		const qa = await hostCliSandbox("nx");
		const { spec, loads } = await agentDirRecorder(qa, { session_runtime: "in-process", no_extensions: true });
		await ensure(qa, spec, signal);
		await warmDefault(qa, signal);
		expect(loadCount(loads)).toBe(0);
	});

	it("a host started without it still loads the agent-dir extension", async ({ signal }) => {
		const qa = await hostCliSandbox("ny");
		const { spec, loads } = await agentDirRecorder(qa, { session_runtime: "in-process" });
		await ensure(qa, spec, signal);
		await warmDefault(qa, signal);
		expect(loadCount(loads)).toBe(1);
	});
});
