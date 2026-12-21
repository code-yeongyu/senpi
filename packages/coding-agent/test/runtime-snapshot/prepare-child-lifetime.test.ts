import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const PREPARE_CHILD_MODULE = new URL("../../src/runtime-snapshot/prepare-child.ts", import.meta.url).pathname;
const CLI_ENTRY = new URL("../../src/cli.ts", import.meta.url).pathname;

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function createChildProbeServer(): Promise<{
	socketPath: string;
	waitForChild: () => Promise<{ pid: number; closed: Promise<number> }>;
	close: () => Promise<void>;
}> {
	const dir = mkdtempSync(join(tmpdir(), "senpi-9254-probe-"));
	const socketPath = join(dir, "probe.sock");
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => resolve());
	});
	return {
		socketPath,
		waitForChild: () =>
			new Promise((resolve, reject) => {
				server.once("connection", (socket) => {
					let buf = "";
					const closed = new Promise<number>((resolveClosed) => {
						socket.once("close", () => resolveClosed(performance.now()));
					});
					socket.on("data", (chunk) => {
						buf += chunk.toString("utf8");
						const nl = buf.indexOf("\n");
						if (nl >= 0) {
							const pid = Number(buf.slice(0, nl).trim());
							resolve({ pid, closed });
						}
					});
					socket.once("error", reject);
				});
			}),
		close: async () => {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

// Linux subreaper observer: sends ZERO signals to child, kills ONLY parent with SIGKILL, and collects exact waitpid WTERMSIG of the orphaned child.
function runLinuxSubreaperSigkillTrial(
	runtime: "node" | "bun",
	parentEntry: string,
	childEntry: string,
	socketPath: string,
	extraEnv: Record<string, string> = {},
): { childSignal: number; childExitCode: number | null; elapsedMs: number } {
	const pyScript = `
import ctypes, json, os, signal, socket, subprocess, sys, time
assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0  # PR_SET_CHILD_SUBREAPER
runtime, parent_entry, child_entry, sock_path = sys.argv[1:5]
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
srv.listen(1)
env = os.environ.copy()
parent = subprocess.Popen([runtime, parent_entry, child_entry], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
srv.settimeout(5.0)
conn, _ = srv.accept()
data = b""
while bytes([10]) not in data:
    chunk = conn.recv(64)
    if not chunk:
        break
    data += chunk
child_pid = int(data.split(bytes([10]), 1)[0].decode().strip())
# Allow synchronous busy loop to engage when testing sync preemption.
conn.close()
srv.close()
os.kill(parent.pid, signal.SIGKILL)
parent.wait()
t0 = time.monotonic()
# Wait strictly without signaling the child; bounded by alarm so a leaked child fails deterministically.
def on_alarm(_sig, _frame):
    raise TimeoutError("child survived >250ms after parent SIGKILL")
signal.signal(signal.SIGALRM, on_alarm)
signal.setitimer(signal.ITIMER_REAL, 0.25)
try:
    _, status = os.waitpid(child_pid, 0)
    elapsed_ms = (time.monotonic() - t0) * 1000.0
finally:
    signal.setitimer(signal.ITIMER_REAL, 0)
sig = os.WTERMSIG(status) if os.WIFSIGNALED(status) else 0
code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else None
print(json.dumps({"childSignal": sig, "childExitCode": code, "elapsedMs": round(elapsed_ms, 2)}))
`;
	const res = spawnSync("python3", ["-c", pyScript, runtime, parentEntry, childEntry, socketPath], {
		env: { ...process.env, ...extraEnv },
		encoding: "utf8",
		timeout: 15_000,
	});
	if (res.status !== 0) {
		throw new Error(`subreaper trial failed (rc=${res.status}): ${res.stderr}`);
	}
	return JSON.parse(res.stdout.trim()) as { childSignal: number; childExitCode: number | null; elapsedMs: number };
}

describe.skipIf(process.platform === "win32")("prepare-child parent lifetime binding (#9254)", () => {
	describe.skipIf(process.platform !== "linux")("Linux subreaper exact-SIGKILL proofs (zero observer signals)", () => {
		it.each([
			{ runtime: "node" as const, mode: "idle", skipPdeathsig: "0" },
			{ runtime: "bun" as const, mode: "idle", skipPdeathsig: "0" },
			{ runtime: "bun" as const, mode: "idle", skipPdeathsig: "1" },
			{ runtime: "node" as const, mode: "sync-busy", skipPdeathsig: "0" },
			{ runtime: "bun" as const, mode: "sync-busy", skipPdeathsig: "1" },
		])(
			"under $runtime ($mode, skipPdeathsig=$skipPdeathsig): parent SIGKILL kills prepare-child strictly by SIGKILL (signal 9) within 100ms with 0 post-death writes",
			({ runtime, mode, skipPdeathsig }) => {
				const dir = mkdtempSync(join(tmpdir(), "senpi-9254-subreaper-"));
				const markerDir = join(dir, "writes");
				const sockPath = join(dir, "probe.sock");
				const childEntry = join(dir, "child-entry.mjs");
				const parentEntry = join(dir, "parent-entry.mjs");
				try {
					const afterReady =
						mode === "sync-busy"
							? "while (true) {}"
							: `setInterval(() => { try { writeFileSync(join(${JSON.stringify(markerDir)}, "leaked-" + Date.now() + ".txt"), "leak"); } catch {} }, 40);`;
					writeFileSync(
						childEntry,
						`import { mkdirSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
const mod = await import(${JSON.stringify(pathToFileURL(PREPARE_CHILD_MODULE).href)});
mod.bindPrepareChildToParentLifetime();
mkdirSync(${JSON.stringify(markerDir)}, { recursive: true });
const conn = createConnection(${JSON.stringify(sockPath)}, () => {
	conn.write(String(process.pid) + "\\n", () => {
		${afterReady}
	});
});
`,
					);
					writeFileSync(
						parentEntry,
						`import { runPrepareChild } from ${JSON.stringify(pathToFileURL(PREPARE_CHILD_MODULE).href)};
await runPrepareChild(process.argv[2], []);
`,
					);

					const trial = runLinuxSubreaperSigkillTrial(runtime, parentEntry, childEntry, sockPath, {
						SENPI_PREPARE_SKIP_PDEATHSIG: skipPdeathsig,
					});
					expect(trial.childSignal).toBe(9);
					expect(trial.childExitCode).toBeNull();
					expect(trial.elapsedMs).toBeLessThanOrEqual(100);
					const leaked = readdirSync(markerDir).filter((f) => f.startsWith("leaked-"));
					expect(leaked).toEqual([]);
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			},
		);
	});

	it.each(["node", "bun"] as const)(
		"under %s: spawn-to-arm ppid mismatch exits strictly by SIGKILL before creating compile-cache or agent dir",
		(runtime) => {
			const dir = mkdtempSync(join(tmpdir(), "senpi-9254-ppid-race-"));
			const xdgCache = join(dir, "xdg-cache");
			const agentDir = join(dir, "agent-dir");
			const cleanEnv: NodeJS.ProcessEnv = {
				...process.env,
				SENPI_RUNTIME_PREPARE_CHILD: "1",
				SENPI_RUNTIME_PREPARE_PARENT_PID: "1",
				XDG_CACHE_HOME: xdgCache,
				BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(dir, "bun-transpiler"),
				HOME: dir,
				PI_CODING_AGENT_DIR: agentDir,
			};
			delete cleanEnv.NODE_COMPILE_CACHE;
			try {
				const res = spawnSync(runtime, [CLI_ENTRY, "--version"], {
					env: cleanEnv,
					encoding: "utf8",
					timeout: 10_000,
				});
				expect(res.signal).toBe("SIGKILL");
				expect(res.status).toBeNull();
				expect(existsSync(xdgCache)).toBe(false);
				expect(existsSync(agentDir)).toBe(false);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it.each([
		{ runtime: "node" as const, signal: "SIGTERM" as const },
		{ runtime: "node" as const, signal: "SIGINT" as const },
		{ runtime: "node" as const, signal: "SIGHUP" as const },
		{ runtime: "bun" as const, signal: "SIGTERM" as const },
		{ runtime: "bun" as const, signal: "SIGINT" as const },
		{ runtime: "bun" as const, signal: "SIGHUP" as const },
	])(
		"under $runtime: catchable $signal joins prepare-child exit before parent exits (zero-window)",
		async ({ runtime, signal }) => {
			const dir = mkdtempSync(join(tmpdir(), "senpi-9254-catchable-"));
			const childEntry = join(dir, "child-entry.mjs");
			const parentEntry = join(dir, "parent-entry.mjs");
			const probe = await createChildProbeServer();
			try {
				writeFileSync(
					childEntry,
					`import { createConnection } from "node:net";
const conn = createConnection(${JSON.stringify(probe.socketPath)}, () => {
	conn.write(String(process.pid) + "\\n");
});
setInterval(() => {}, 10_000);
`,
				);
				writeFileSync(
					parentEntry,
					`import { runPrepareChild } from ${JSON.stringify(pathToFileURL(PREPARE_CHILD_MODULE).href)};
await runPrepareChild(process.argv[2], []);
`,
				);
				const childReady = probe.waitForChild();
				const parent = spawn(runtime, [parentEntry, childEntry], { stdio: ["ignore", "pipe", "pipe"] });
				const { pid: childPid } = await childReady;
				expect(childPid).toBeGreaterThan(0);

				parent.kill(signal);
				const [code, endedBy] = await once(parent, "exit");
				const childAliveAtParentExit = isAlive(childPid);
				if (childAliveAtParentExit) {
					try {
						process.kill(childPid, "SIGKILL");
					} catch {
						// cleanup on RED
					}
				}
				expect({ code, endedBy }).toEqual({ code: null, endedBy: signal });
				expect(childAliveAtParentExit).toBe(false);
			} finally {
				await probe.close();
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});
