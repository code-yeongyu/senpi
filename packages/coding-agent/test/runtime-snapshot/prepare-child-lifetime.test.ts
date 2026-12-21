import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const PREPARE_CHILD_MODULE = new URL("../../src/runtime-snapshot/prepare-child.ts", import.meta.url).pathname;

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

describe.skipIf(process.platform === "win32")("prepare-child parent lifetime binding (#9254)", () => {
	it.each(["node", "bun"] as const)(
		"under %s: uncatchable parent SIGKILL kills prepare-child within 100ms with 0 post-death writes",
		async (runtime) => {
			const dir = mkdtempSync(join(tmpdir(), "senpi-9254-sigkill-"));
			const markerDir = join(dir, "writes");
			const childEntry = join(dir, "child-entry.mjs");
			const parentEntry = join(dir, "parent-entry.mjs");
			const probe = await createChildProbeServer();
			try {
				writeFileSync(
					childEntry,
					`import { mkdirSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
const mod = await import(${JSON.stringify(pathToFileURL(PREPARE_CHILD_MODULE).href)});
if (typeof mod.bindPrepareChildToParentLifetime === "function") {
	mod.bindPrepareChildToParentLifetime();
}
mkdirSync(${JSON.stringify(markerDir)}, { recursive: true });
const conn = createConnection(${JSON.stringify(probe.socketPath)}, () => {
	conn.write(String(process.pid) + "\\n");
});
setInterval(() => {
	try { writeFileSync(join(${JSON.stringify(markerDir)}, "leaked-" + Date.now() + ".txt"), "leak"); } catch {}
}, 40);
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
				const { pid: childPid, closed } = await childReady;
				expect(childPid).toBeGreaterThan(0);

				// Uncatchable parent SIGKILL with zero observer signals to the child.
				const killAt = performance.now();
				parent.kill("SIGKILL");
				await once(parent, "exit");

				const closedAt = await Promise.race([
					closed,
					new Promise<number>((resolve) => {
						const t = setTimeout(() => resolve(-1), 250);
						t.unref();
					}),
				]);
				if (closedAt < 0) {
					try {
						process.kill(childPid, "SIGKILL");
					} catch {
						// cleanup on RED
					}
				}
				const elapsedMs = closedAt >= 0 ? closedAt - killAt : -1;
				expect(elapsedMs).toBeGreaterThanOrEqual(0);
				expect(elapsedMs).toBeLessThanOrEqual(100);
				const leaked = readdirSync(markerDir).filter((f) => f.startsWith("leaked-"));
				expect(leaked).toEqual([]);
			} finally {
				await probe.close();
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it.each(["node", "bun"] as const)(
		"under %s: catchable SIGTERM joins prepare-child exit before parent exits (zero-window)",
		async (runtime) => {
			const dir = mkdtempSync(join(tmpdir(), "senpi-9254-sigterm-"));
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

				parent.kill("SIGTERM");
				const [code, signal] = await once(parent, "exit");
				const childAliveAtParentExit = isAlive(childPid);
				if (childAliveAtParentExit) {
					try {
						process.kill(childPid, "SIGKILL");
					} catch {
						// cleanup on RED
					}
				}
				expect({ code, signal }).toEqual({ code: null, signal: "SIGTERM" });
				expect(childAliveAtParentExit).toBe(false);
			} finally {
				await probe.close();
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});
