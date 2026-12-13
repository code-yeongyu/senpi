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
import {
	type HostCliResult,
	type HostCliSandbox,
	hostCliSandbox,
	onlyJsonLine,
	runHostCli,
	sweepHostCliSandboxes,
} from "./host-cli-support.ts";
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

/** A second spec in the same sandbox: no extensions of its own, discovery as `core` says. */
async function writeSpec(qa: HostCliSandbox, name: string, core: Record<string, unknown>): Promise<string> {
	const spec = join(qa.specDir, name);
	await writeFile(spec, JSON.stringify({ spec_version: 1, core: { multi_session: true, extensions: [], ...core } }), {
		mode: 0o600,
	});
	return spec;
}

async function ensure(qa: HostCliSandbox, spec: string, signal: AbortSignal): Promise<Record<string, unknown>> {
	const result = await runEnsure(qa, spec, signal);
	expect(result.exitCode, result.stdout + result.stderr).toBe(0);
	return onlyJsonLine(result);
}

async function runEnsure(
	qa: HostCliSandbox,
	spec: string,
	signal: AbortSignal,
	extraArgs: readonly string[] = [],
): Promise<HostCliResult> {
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
			...extraArgs,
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
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		stdout += chunk.toString();
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const [code] = await once(child, "close", { signal });
	return { exitCode: typeof code === "number" ? code : -1, stdout, stderr };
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

	it("an ensure asking for it refuses a running host that discovers, and opens nothing there", async ({ signal }) => {
		const qa = await hostCliSandbox("nr");
		const { spec, loads } = await agentDirRecorder(qa, { session_runtime: "in-process" });
		const started = await ensure(qa, spec, signal);
		const isolated = await writeSpec(qa, "isolated.json", { session_runtime: "in-process", no_extensions: true });

		// The default (upgrade) policy and an attach-only one: neither attaches to the looser host.
		for (const policy of [[], ["--policy", "never"]]) {
			const refused = await runEnsure(qa, isolated, signal, policy);
			expect(refused.exitCode, refused.stdout + refused.stderr).toBe(3);
			const answer = onlyJsonLine(refused);
			expect(answer).toMatchObject({ action: "refuse", reason: "profile_isolation_unmet" });
			// A refusal hands back nothing to attach with: no pid, no reuse, no hold on the host.
			expect(answer).not.toHaveProperty("pid");
			expect(answer).not.toHaveProperty("reused");
		}

		const status = onlyJsonLine(await runHostCli(qa, ["status", "--json"]));
		expect(status.instanceId).toBe(started.instanceId);
		expect(status.sessions).toMatchObject({ total: 0 });
		expect(loadCount(loads)).toBe(0);
	});

	it("an ensure with discovery on still attaches to a running host started with it", async ({ signal }) => {
		const qa = await hostCliSandbox("na");
		const { spec } = await agentDirRecorder(qa, { session_runtime: "in-process", no_extensions: true });
		const started = await ensure(qa, spec, signal);
		const discovering = await writeSpec(qa, "discovering.json", { session_runtime: "in-process" });

		const attached = await ensure(qa, discovering, signal);
		expect(attached).toMatchObject({ action: "reuse", reused: true, instanceId: started.instanceId });
	});
});
