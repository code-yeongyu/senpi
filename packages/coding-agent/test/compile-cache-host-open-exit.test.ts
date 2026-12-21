import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const BUNDLE_CLI = resolve(__dirname, "..", "dist", "bundle", "cli.js");
const PRINT_THEN_EXIT_MODULE = resolve(__dirname, "..", "src", "cli", "print-then-exit.ts");
const MAIN_MODULE = resolve(__dirname, "..", "src", "main.ts");

function countFilesRecursive(dir: string): number {
	if (!existsSync(dir)) return 0;
	let count = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.isFile()) count += 1;
		else if (entry.isDirectory()) count += countFilesRecursive(join(dir, entry.name));
	}
	return count;
}

describe.skipIf(process.platform !== "linux" || !existsSync(BUNDLE_CLI))(
	"shared Bun compile-cache flush before stdout and exit (#9252)",
	() => {
		it("flushes inherited NODE_COMPILE_CACHE before emitting host session open JSON so exit completes without a post-response flush stage", async () => {
			const dir = mkdtempSync(join(tmpdir(), "senpi-9252-host-open-"));
			const proj = join(dir, "proj");
			const tmp = join(dir, "tmp");
			const compileCacheDir = join(dir, "node-cc");
			mkdirSync(proj, { recursive: true });
			mkdirSync(tmp, { recursive: true });
			let hostPid: number | undefined;
			try {
				const env: NodeJS.ProcessEnv = {
					...process.env,
					HOME: join(dir, "home"),
					PI_CODING_AGENT_DIR: join(dir, "agent"),
					XDG_CONFIG_HOME: join(dir, "xdg-cfg"),
					XDG_STATE_HOME: join(dir, "xdg-state"),
					XDG_CACHE_HOME: join(dir, "xdg-cache"),
					TMPDIR: tmp,
					NODE_COMPILE_CACHE: compileCacheDir,
					BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(dir, "bun-tc"),
				};
				const child = spawn("bun", [BUNDLE_CLI, "host", "session", "open", "--cwd", proj], {
					cwd: proj,
					env,
					stdio: ["ignore", "pipe", "pipe"],
				});
				let stdout = "";
				let stderr = "";
				let tOut: number | null = null;
				let cacheFilesAtStdout = 0;

				child.stderr.on("data", (chunk: Buffer) => {
					stderr += chunk.toString("utf8");
				});
				child.stdout.on("data", (chunk: Buffer) => {
					stdout += chunk.toString("utf8");
					if (tOut === null && stdout.includes("\n")) {
						tOut = performance.now();
						cacheFilesAtStdout = countFilesRecursive(compileCacheDir);
					}
				});

				const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
					const timer = setTimeout(() => {
						child.kill("SIGKILL");
						rejectExit(new Error(`host session open timed out; stderr=${stderr}`));
					}, 30_000);
					child.once("error", (err) => {
						clearTimeout(timer);
						rejectExit(err);
					});
					child.once("exit", (code) => {
						clearTimeout(timer);
						resolveExit(code);
					});
				});
				const tExit = performance.now();

				expect(exitCode, `stderr: ${stderr}`).toBe(0);
				expect(tOut).not.toBeNull();
				const payload = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as {
					action?: string;
					pid?: number;
				};
				hostPid = payload.pid;
				expect(payload.action).toBe("open");

				const outputToExitMs = tExit - (tOut ?? tExit);
				// Causal proof: inherited compile cache is already materialized on disk BEFORE stdout arrives,
				// so process.exit() has nothing left to flush (pre-fix took ~2,400-3,700 ms after stdout).
				expect(cacheFilesAtStdout).toBeGreaterThan(0);
				expect(outputToExitMs).toBeLessThanOrEqual(400);
			} finally {
				if (hostPid !== undefined) {
					try {
						process.kill(hostPid, "SIGTERM");
					} catch {}
					const deadline = Date.now() + 3_000;
					while (Date.now() < deadline) {
						try {
							process.kill(hostPid, 0);
							await new Promise((r) => setTimeout(r, 50));
						} catch {
							break;
						}
					}
					try {
						process.kill(hostPid, "SIGKILL");
					} catch {}
				}
				rmSync(dir, { recursive: true, force: true });
			}
		}, 45_000);

		it("flushes inherited NODE_COMPILE_CACHE inside exitAfterOutput before delivering stdout", async () => {
			const dir = mkdtempSync(join(tmpdir(), "senpi-9252-exit-after-output-"));
			const compileCacheDir = join(dir, "node-cc");
			try {
				const script = [
					`await import(${JSON.stringify(pathToFileURL(MAIN_MODULE).href)});`,
					`const { exitAfterOutput } = await import(${JSON.stringify(pathToFileURL(PRINT_THEN_EXIT_MODULE).href)});`,
					`await exitAfterOutput("ONE_SHOT_READY\\n", 0);`,
				].join("\n");
				const child = spawn("bun", ["-e", script], {
					cwd: dir,
					env: {
						...process.env,
						NODE_COMPILE_CACHE: compileCacheDir,
						BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(dir, "bun-tc"),
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
				let stdout = "";
				let stderr = "";
				let tOut: number | null = null;
				let cacheFilesAtStdout = 0;

				child.stderr.on("data", (chunk: Buffer) => {
					stderr += chunk.toString("utf8");
				});
				child.stdout.on("data", (chunk: Buffer) => {
					stdout += chunk.toString("utf8");
					if (tOut === null && stdout.includes("ONE_SHOT_READY\n")) {
						tOut = performance.now();
						cacheFilesAtStdout = countFilesRecursive(compileCacheDir);
					}
				});

				const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
					const timer = setTimeout(() => {
						child.kill("SIGKILL");
						rejectExit(new Error(`exitAfterOutput child timed out; stderr=${stderr}`));
					}, 30_000);
					child.once("error", (err) => {
						clearTimeout(timer);
						rejectExit(err);
					});
					child.once("exit", (code) => {
						clearTimeout(timer);
						resolveExit(code);
					});
				});
				const tExit = performance.now();

				expect(exitCode, `stderr: ${stderr}`).toBe(0);
				expect(tOut).not.toBeNull();
				expect(cacheFilesAtStdout).toBeGreaterThan(0);
				expect(tExit - (tOut ?? tExit)).toBeLessThanOrEqual(400);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 45_000);
	},
);
