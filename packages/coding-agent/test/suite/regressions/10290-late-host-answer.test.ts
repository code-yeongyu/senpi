/**
 * senpi#10290: under policy `fallback`, a host that is alive but does not answer the compatibility check
 * within its limit is not known to be ours, so it stays and the ensure falls back instead of reusing it.
 * A later answer from the same run is judged first: a host of this build still reuses. A host that is
 * really gone (no listener, dead socket entry) is still replaced.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../../../src/config.ts";
import { engineBuildIdentity } from "../../../src/core/engine-build-identity.ts";
import { DEFAULT_HOST_LAUNCH_SPEC } from "../../../src/modes/rpc/host-launch-spec.ts";
import { probeHost } from "../../../src/modes/rpc/host-probe.ts";
import { HOST_EXIT_FALLBACK, HOST_EXIT_OK, runHostRequest } from "../../../src/modes/rpc/host-runner.ts";
import { processIsLive } from "../../../src/utils/process-identity.ts";
import { hostSpawnEnv } from "../../helpers/rpc-host-spawn-env.ts";
import { reapSpawnedHosts } from "../../helpers/spawned-host-reaper.ts";

const fixture = join(import.meta.dirname, "..", "..", "fixtures", "rpc-host-fixture.mjs");
const CAPABILITIES = ["multi_session", "extension_events", "session_context", "session_kind"];
const PROBE_TIMEOUT_MS = 200;

const roots: string[] = [];
const servers: Server[] = [];
const connections = new Set<Socket>();
const children: ChildProcess[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const connection of connections) connection.destroy();
	connections.clear();
	for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
	const pending = roots.splice(0);
	await reapSpawnedHosts({ children: children.splice(0), roots: pending });
	for (const root of pending) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

type Qa = { readonly root: string; readonly agentDir: string; readonly socket: string };

async function scratch(label: string): Promise<Qa> {
	const root = await mkdtemp(join(tmpdir(), `senpi-10290-${label}-`));
	roots.push(root);
	return { root, agentDir: join(root, "agent"), socket: join(root, "rpc.sock") };
}

/** A host that answers the compatibility check from ask `answerFrom` on; `earlier` says what the asks before it get, by default silence. */
async function startLateAnswerHost(
	socketPath: string,
	protocol: Readonly<Record<string, unknown>>,
	answerFrom = 2,
	earlier: (ordinal: number) => "hang up" | "unusable" | ((id: unknown) => object) | undefined = () => undefined,
): Promise<{ readonly server: Server; readonly connections: () => number; readonly answered: () => number }> {
	let connectionCount = 0;
	let answered = 0;
	const server = createServer((connection: Socket) => {
		const ordinal = ++connectionCount;
		connections.add(connection);
		connection.on("close", () => connections.delete(connection));
		connection.on("error", () => {});
		let buffer = "";
		connection.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				const request: unknown = JSON.parse(line);
				const id = typeof request === "object" && request !== null && "id" in request ? request.id : undefined;
				if (ordinal < answerFrom) {
					// Without a reply named here, earlier asks are held silent past the limit; the host is alive.
					const reply = earlier(ordinal);
					if (reply === "hang up") connection.destroy();
					else if (reply === "unusable") connection.end("not a record\n");
					else if (reply !== undefined) connection.write(`${JSON.stringify(reply(id))}\n`);
					continue;
				}
				answered++;
				connection.write(
					`${JSON.stringify({
						id,
						type: "response",
						command: "get_protocol_info",
						success: true,
						data: protocol,
					})}\n`,
				);
			}
		});
	});
	servers.push(server);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => resolve());
	});
	return { server, connections: () => connectionCount, answered: () => answered };
}

function protocolOf(engineVersion: string, engineOrdinal: readonly number[]): Record<string, unknown> {
	return {
		protocolVersion: 1,
		serverVersion: VERSION,
		capabilities: CAPABILITIES,
		instanceId: "late-host-instance",
		generation: 0,
		engineVersion,
		engineOrdinal,
	};
}

function captureTimeoutLog(): string[] {
	const lines: string[] = [];
	const write = process.stderr.write.bind(process.stderr);
	vi.spyOn(process.stderr, "write").mockImplementation((chunk, ...rest) => {
		if (typeof chunk === "string" && chunk.includes("probe_before")) {
			lines.push(chunk);
			return true;
		}
		return write(chunk, ...rest);
	});
	return lines;
}

function refuseToSpawn(): never {
	throw new Error("a host was spawned when none should have been");
}

describe.skipIf(process.platform === "win32")(
	"policy fallback with a host that answers after the probe limit (#10290)",
	() => {
		it("keeps a live host of another version that answers after the limit, and returns fallback", async () => {
			const qa = await scratch("other-version");
			const otherVersion = `other-${engineBuildIdentity().text}`;
			const late = await startLateAnswerHost(qa.socket, protocolOf(otherVersion, [1999, 1, 1, 0, 0]));
			const stderr = captureTimeoutLog();

			const outcome = await runHostRequest({
				action: "ensure",
				target: { socket: qa.socket, agentDir: qa.agentDir },
				spec: DEFAULT_HOST_LAUNCH_SPEC,
				policy: "fallback",
				_test: { probeTimeoutMs: PROBE_TIMEOUT_MS, ensureHost: { launch: refuseToSpawn } },
			});

			expect(outcome.exitCode).toBe(HOST_EXIT_FALLBACK);
			expect(outcome.payload).toMatchObject({
				action: "fallback",
				reason: "engine_mismatch",
				socket: qa.socket,
				host: { engineVersion: otherVersion },
			});
			expect(late.answered()).toBe(1);
			expect(late.connections()).toBe(2);
			expect(late.server.listening).toBe(true);
			expect(stderr.join("")).toContain(`timed out after ${PROBE_TIMEOUT_MS} ms`);
		});

		it("keeps a silent live host as fallback when it never answers the probe", async () => {
			const qa = await scratch("silent");
			const otherVersion = `other-${engineBuildIdentity().text}`;
			const silent = await startLateAnswerHost(
				qa.socket,
				protocolOf(otherVersion, [1999, 1, 1, 0, 0]),
				Number.POSITIVE_INFINITY,
			);
			const stderr = captureTimeoutLog();

			const outcome = await runHostRequest({
				action: "ensure",
				target: { socket: qa.socket, agentDir: qa.agentDir },
				spec: DEFAULT_HOST_LAUNCH_SPEC,
				policy: "fallback",
				_test: { probeTimeoutMs: PROBE_TIMEOUT_MS, ensureHost: { launch: refuseToSpawn } },
			});

			expect(outcome.exitCode).toBe(HOST_EXIT_FALLBACK);
			expect(outcome.payload).toMatchObject({
				action: "fallback",
				reason: "probe_timeout",
				socket: qa.socket,
				host: null,
			});
			expect(silent.answered()).toBe(0);
			expect(silent.connections()).toBe(2);
			expect(silent.server.listening).toBe(true);
			expect(stderr.join("")).toContain(`timed out after ${PROBE_TIMEOUT_MS} ms`);
		});

		it("reuses a host of the same version that answers after the limit", async () => {
			const qa = await scratch("same-version");
			const identity = engineBuildIdentity();
			const late = await startLateAnswerHost(qa.socket, protocolOf(identity.text, identity.ordinal));

			const outcome = await runHostRequest({
				action: "ensure",
				target: { socket: qa.socket, agentDir: qa.agentDir },
				spec: DEFAULT_HOST_LAUNCH_SPEC,
				policy: "fallback",
				_test: { probeTimeoutMs: PROBE_TIMEOUT_MS, ensureHost: { launch: refuseToSpawn } },
			});

			expect(outcome.exitCode).toBe(HOST_EXIT_OK);
			expect(outcome.payload).toMatchObject({ action: "reuse", reused: true, socket: qa.socket });
			expect(late.server.listening).toBe(true);
		});

		const overloaded = (id: unknown) => ({
			id,
			type: "response",
			command: "get_protocol_info",
			success: false,
			error: "host overloaded",
			errorCode: "host_overloaded",
			errorData: { retry_after_ms: 1000 },
		});

		it.each([
			["says it is overloaded each time", [overloaded, overloaded], "probe_unanswered"],
			["says it is overloaded, then names another version", [overloaded], "engine_mismatch"],
			["hangs up without an answer, then names another version", ["hang up"], "engine_mismatch"],
			["sends an unusable answer, then names another version", ["unusable"], "engine_mismatch"],
		] as const)("keeps a live host that %s", async (_name, first, reason) => {
			const qa = await scratch("busy");
			const otherVersion = `other-${engineBuildIdentity().text}`;
			const host = await startLateAnswerHost(
				qa.socket,
				protocolOf(otherVersion, [1999, 1, 1, 0, 0]),
				reason === "probe_unanswered" ? Number.POSITIVE_INFINITY : first.length + 1,
				(ordinal) => first[Math.min(ordinal, first.length) - 1],
			);

			const outcome = await runHostRequest({
				action: "ensure",
				target: { socket: qa.socket, agentDir: qa.agentDir },
				spec: DEFAULT_HOST_LAUNCH_SPEC,
				policy: "fallback",
				_test: { probeTimeoutMs: PROBE_TIMEOUT_MS, ensureHost: { launch: refuseToSpawn } },
			});

			expect(outcome.payload).toMatchObject({ action: "fallback", reason, socket: qa.socket });
			expect(outcome.exitCode).toBe(HOST_EXIT_FALLBACK);
			expect(host.server.listening).toBe(true);
		});

		it("starts a host where none has been, without asking twice", async () => {
			const qa = await scratch("first-run");
			const stderr = captureTimeoutLog();

			const outcome = await runHostRequest({
				action: "ensure",
				target: { socket: qa.socket, agentDir: qa.agentDir },
				spec: DEFAULT_HOST_LAUNCH_SPEC,
				policy: "fallback",
				_test: {
					probeTimeoutMs: PROBE_TIMEOUT_MS,
					ensureHost: {
						spawn: {
							command: process.execPath,
							args: [fixture, qa.socket, VERSION, CAPABILITIES.join(","), "answer"],
						},
					},
				},
			});

			expect(outcome.payload).toMatchObject({ action: "start", reused: false, socket: qa.socket });
			expect(outcome.exitCode).toBe(HOST_EXIT_OK);
			expect(stderr.join("")).not.toContain("asking once more");
		});

		it("replaces a host that is really gone, even with its dead socket entry still on disk", async () => {
			const qa = await scratch("gone");
			await leaveDeadSocket(qa.socket);

			const outcome = await runHostRequest({
				action: "ensure",
				target: { socket: qa.socket, agentDir: qa.agentDir },
				spec: DEFAULT_HOST_LAUNCH_SPEC,
				policy: "fallback",
				_test: {
					probeTimeoutMs: PROBE_TIMEOUT_MS,
					ensureHost: {
						spawn: {
							command: process.execPath,
							args: [fixture, qa.socket, VERSION, CAPABILITIES.join(","), "answer"],
						},
					},
				},
			});

			expect(outcome.exitCode).toBe(HOST_EXIT_OK);
			expect(outcome.payload).toMatchObject({ action: "start", reused: false, socket: qa.socket });
			const pid = Number(outcome.payload.pid);
			expect(processIsLive(pid)).toBe(true);
			expect(await probeHost({ socket: qa.socket, timeoutMs: 5_000, keyRoot: qa.agentDir })).toMatchObject({
				protocolVersion: 1,
			});
		});
	},
);

/** A listener that bound the socket and was killed, leaving its filesystem entry with nobody behind it. */
async function leaveDeadSocket(socketPath: string): Promise<void> {
	const script = [
		'const net = require("node:net");',
		'net.createServer(() => {}).listen(process.env.DEAD_SOCKET, () => process.stdout.write("listening\\n"));',
		"setInterval(() => {}, 1000);",
	].join(" ");
	const child = spawn(process.execPath, ["-e", script], {
		stdio: ["ignore", "pipe", "ignore"],
		env: { ...hostSpawnEnv(), DEAD_SOCKET: socketPath },
	});
	children.push(child);
	await new Promise<void>((resolve, reject) => {
		child.stdout?.once("data", () => resolve());
		child.once("exit", (code) => reject(new Error(`dead-socket listener exited before listening (code ${code})`)));
	});
	const exited = once(child, "exit");
	child.kill("SIGKILL");
	await exited;
}
