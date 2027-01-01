import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ENV_AGENT_DIR, getDebugLogPath } from "../../src/config.ts";
import { runPrepareChild } from "../../src/runtime-snapshot/prepare-child.ts";
import { runParentSigkillTrial } from "./parent-sigkill-observer.ts";

const PREPARE_CHILD_URL = new URL("../../src/runtime-snapshot/prepare-child.ts", import.meta.url).href;
const CLI_ENTRY = new URL("../../src/cli.ts", import.meta.url).pathname;

// Preloaded into every thread of a child: the main thread runs on, a worker blocks before its own code starts.
const BLOCK_WORKERS_URL = `data:text/javascript,${encodeURIComponent(
	'import { isMainThread } from "node:worker_threads"; if (!isMainThread) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);',
)}`;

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

const PARENT_SOURCE = `import { runPrepareChild } from ${JSON.stringify(PREPARE_CHILD_URL)};
await runPrepareChild(process.argv[2], []);
`;

/** Paths for one trial, removed when the calling test ends. The child creates `workedPath` once it has worked. */
function createTrialFiles() {
	const dir = mkdtempSync(join(tmpdir(), "senpi-9418-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const parentEntry = join(dir, "parent-entry.mjs");
	writeFileSync(parentEntry, PARENT_SOURCE);
	return {
		parentEntry,
		childEntry: join(dir, "child-entry.mjs"),
		socketPath: join(dir, "probe.sock"),
		workedPath: join(dir, "worked"),
		agentDir: join(dir, "agent"),
		compileCacheDir: join(dir, "compile-cache"),
	};
}

function filesIn(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, withFileTypes: true }).flatMap((e) => (e.isFile() ? [e.name] : []));
}

describe.skipIf(process.platform === "win32")("prepare-child parent lifetime binding (#9254)", () => {
	describe.skipIf(process.platform !== "linux")("Linux subreaper exact-SIGKILL proofs (zero observer signals)", () => {
		// No claim about writes here: an armed watchdog still has to be scheduled after the parent's death, so a child
		// that is already working can finish a write of that moment. What holds is that the lifetime binding ends it.
		it.each([
			{ runtime: "node" as const, mode: "idle", skipPdeathsig: "0" },
			{ runtime: "bun" as const, mode: "idle", skipPdeathsig: "0" },
			{ runtime: "bun" as const, mode: "idle", skipPdeathsig: "1" },
			{ runtime: "node" as const, mode: "sync-busy", skipPdeathsig: "0" },
			{ runtime: "bun" as const, mode: "sync-busy", skipPdeathsig: "1" },
		])(
			"under $runtime ($mode, skipPdeathsig=$skipPdeathsig): parent SIGKILL ends a working prepare child strictly by SIGKILL (signal 9)",
			({ runtime, mode, skipPdeathsig }) => {
				const files = createTrialFiles();
				writeFileSync(
					files.childEntry,
					`import { createConnection } from "node:net";
import { bindPrepareChildToParentLifetime } from ${JSON.stringify(PREPARE_CHILD_URL)};
bindPrepareChildToParentLifetime();
const conn = createConnection(${JSON.stringify(files.socketPath)}, () => {
	conn.write(String(process.pid) + "\\n", () => {
		${mode === "sync-busy" ? "while (true) {}" : "setInterval(() => {}, 10_000);"}
	});
});
`,
				);
				const trial = runParentSigkillTrial({
					runtime,
					...files,
					env: { SENPI_PREPARE_SKIP_PDEATHSIG: skipPdeathsig },
				});
				expect(trial).toEqual({ childSignal: 9, childExitCode: null, survived: false });
			},
		);

		// #9418: Node has no guard but the watchdog, so binding must not return before it is armed. The parent is dead
		// and reaped before the child binds, which makes the order certain. The child withholds the parent's pid, so
		// that only the watchdog can notice: a parent that dies right after the first ppid check looks the same.
		// Node writes an enabled compile cache even when a process kills itself, so that would count as work too.
		it("under node: a parent that dies before the watchdog is armed leaves a child that never starts to work", () => {
			const files = createTrialFiles();
			writeFileSync(
				files.childEntry,
				`import { writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { bindPrepareChildToParentLifetime } from ${JSON.stringify(PREPARE_CHILD_URL)};
const conn = createConnection(${JSON.stringify(files.socketPath)}, () => conn.write(String(process.pid) + "\\n"));
conn.once("data", () => {
	delete process.env.SENPI_RUNTIME_PREPARE_PARENT_PID;
	bindPrepareChildToParentLifetime();
	writeFileSync(${JSON.stringify(files.workedPath)}, "");
	setInterval(() => {}, 10_000);
});
`,
			);
			const trial = runParentSigkillTrial({
				runtime: "node",
				...files,
				env: { NODE_COMPILE_CACHE: files.compileCacheDir },
			});
			expect(filesIn(files.compileCacheDir)).toEqual([]);
			expect({ worked: existsSync(files.workedPath), ...trial }).toEqual({
				worked: false,
				childSignal: 9,
				childExitCode: null,
				survived: false,
			});
		});
	});

	// #9418: the outcome when the only guard under Node is missing.
	it.each([
		{ reason: "never arms", execArgv: ["--import", BLOCK_WORKERS_URL], beforeBind: "" },
		{ reason: "has no pipe", execArgv: [], beforeBind: 'process.env.SENPI_RUNTIME_PREPARE_LIFETIME_FD = "99";' },
	])(
		"under node: a watchdog that $reason ends the prepare child before it works, and the launch logs it and goes on",
		async ({ execArgv, beforeBind }) => {
			const files = createTrialFiles();
			vi.stubEnv(ENV_AGENT_DIR, files.agentDir);
			vi.stubEnv("NODE_COMPILE_CACHE", files.compileCacheDir);
			onTestFinished(() => void vi.unstubAllEnvs());
			writeFileSync(
				files.childEntry,
				`import { writeFileSync } from "node:fs";
import { bindPrepareChildToParentLifetime } from ${JSON.stringify(PREPARE_CHILD_URL)};
${beforeBind}
bindPrepareChildToParentLifetime();
writeFileSync(${JSON.stringify(files.workedPath)}, "");
`,
			);
			expect(await runPrepareChild(files.childEntry, [], { execArgv })).toBe("failed");
			expect(existsSync(files.workedPath)).toBe(false);
			expect(filesIn(files.compileCacheDir)).toEqual([]);
			expect(existsSync(getDebugLogPath())).toBe(true);
		},
	);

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
				writeFileSync(parentEntry, PARENT_SOURCE);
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
