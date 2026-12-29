import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeServer } from "../../src/core/extensions/builtin/mcp/config.ts";
import { ServerConnection } from "../../src/core/extensions/builtin/mcp/connection.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import { reapProcessTree } from "../../src/core/extensions/builtin/mcp/process-tree.ts";
import { assertProcessDead } from "./fixtures/spawn-fixture.ts";

const IDLE = "setInterval(() => {}, 60000);";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function makeRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "senpi-mcp-orphans-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	return root;
}

function killAfterTest(pid: number): void {
	cleanups.push(() => {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone: the expected outcome.
		}
	});
}

/** A launcher that, like `npx`, stays the parent of the server it starts and reports the server's pid. */
function launcherSource(report: string): string {
	return `const server = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(IDLE)}], { stdio: "ignore" });
${report}
${IDLE}`;
}

/** Puts a `pgrep` first on PATH that answers only after `seconds`, like one starting on a loaded machine. */
async function slowDownPgrep(root: string, seconds: number): Promise<void> {
	const pgrep = join(root, "pgrep");
	await writeFile(pgrep, `#!/bin/sh\nsleep ${seconds}\nPATH="$REAL_PATH" exec pgrep "$@"\n`);
	await chmod(pgrep, 0o755);
	vi.stubEnv("REAL_PATH", process.env.PATH);
	vi.stubEnv("PATH", `${root}${delimiter}${process.env.PATH}`);
}

describe("servers behind a launcher", () => {
	it("are all ended after a connect that times out, the diagnostic rerun's server included", async () => {
		const root = await makeRoot();
		const pidFile = join(root, "servers.txt");
		const launcher = launcherSource(
			`require("node:fs").appendFileSync(${JSON.stringify(pidFile)}, server.pid + "\\n");`,
		);
		const connection = new ServerConnection({
			config: normalizeServer({ command: process.execPath, args: ["-e", launcher], connectTimeoutMs: 2000 }),
			logger: createMcpLogger("silent", { logDir: root }),
			serverName: "silent",
		});
		cleanups.push(() => connection.dispose());

		await expect(connection.connect()).rejects.toThrow("diagnostic rerun timed out after 5000ms");

		const servers = (await readFile(pidFile, "utf8")).trim().split("\n").map(Number);
		servers.forEach(killAfterTest);
		expect(servers.length).toBeGreaterThanOrEqual(2);
		for (const server of servers) await assertProcessDead(server);
	});

	it.skipIf(process.platform === "win32")("are ended when the rerun stops on its output limit", async () => {
		const root = await makeRoot();
		const pidFile = join(root, "servers.txt");
		const launcher = launcherSource(
			`require("node:fs").appendFileSync(${JSON.stringify(pidFile)}, server.pid + "\\n");
setInterval(() => process.stdout.write("noise ".repeat(200) + "\\n"), 5);`,
		);
		const connection = new ServerConnection({
			config: normalizeServer({ command: process.execPath, args: ["-e", launcher], connectTimeoutMs: 2000 }),
			logger: createMcpLogger("noisy", { logDir: root }),
			serverName: "noisy",
		});
		cleanups.push(() => connection.dispose());
		await slowDownPgrep(root, 0.3);

		await expect(connection.connect()).rejects.toThrow("noise noise");

		const servers = (await readFile(pidFile, "utf8")).trim().split("\n").map(Number);
		servers.forEach(killAfterTest);
		for (const server of servers) await assertProcessDead(server);
	});

	// Linux starts no pgrep.
	it.runIf(process.platform === "darwin")("are ended when pgrep needs more than a second", async () => {
		const root = await makeRoot();
		const launcher = spawn(process.execPath, ["-e", launcherSource("console.log(server.pid);")], {
			stdio: ["ignore", "pipe", "inherit"],
		});
		if (launcher.pid === undefined) throw new Error("launcher did not start");
		killAfterTest(launcher.pid);
		const [line] = await once(launcher.stdout, "data", { signal: AbortSignal.timeout(5_000) });
		const server = Number(String(line).trim());
		killAfterTest(server);

		await slowDownPgrep(root, 1.2);
		await reapProcessTree(launcher.pid, { termWaitMs: 1_000, killWaitMs: 1_000 });

		await assertProcessDead(server);
	});
});
