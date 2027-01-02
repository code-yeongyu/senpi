import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { makeTempDir } from "../../../../scripts/vitest-temp.ts";
import { normalizeServer } from "../../src/core/extensions/builtin/mcp/config.ts";
import { ServerConnection } from "../../src/core/extensions/builtin/mcp/connection.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import { reapProcessTree } from "../../src/core/extensions/builtin/mcp/process-tree.ts";
import { takeWindowsServer, trackWindowsServer } from "../../src/core/extensions/builtin/mcp/windows-server-job.ts";
import { assertProcessDead } from "./fixtures/spawn-fixture.ts";

// senpi#10269 with real processes. CI runs this file under Bun, where a server gets a job, and under Node, where
// `bun:ffi` is missing and the stop looks the processes up. The launcher is `cmd`: children of Node end with it.

const IDLE = "setInterval(() => {}, 60000);";
const isBun = process.versions.bun !== undefined;
const started: ChildProcess[] = [];
const errors: string[] = [];
const logger = { error: (message: string, data?: unknown) => errors.push(`${message} ${JSON.stringify(data)}`) };
afterEach(() => {
	for (const child of started.splice(0)) child.kill();
	errors.length = 0;
});

/** A server that ignores a closed stdin and writes its pid to stdout and to `servers.txt`. */
function serverIn(folder: string): { readonly script: string; readonly pids: () => number[] } {
	const script = join(folder, "server.cjs");
	const pidFile = join(folder, "servers.txt");
	writeFileSync(
		script,
		`require("node:fs").appendFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n");
process.stdout.write(process.pid + "\\n");
${IDLE}`,
	);
	return { script, pids: () => readFileSync(pidFile, "utf8").trim().split("\n").map(Number) };
}

async function startBehindCmd(
	line: (command: string) => string,
): Promise<{ root: ChildProcess; rootPid: number; serverPid: number; exited: Promise<unknown> }> {
	const { script } = serverIn(makeTempDir(join(tmpdir(), "senpi-10269-")));
	const root = spawn("cmd.exe", ["/d", "/s", "/c", `"${line(`"${process.execPath}" "${script}"`)}"`], {
		stdio: ["pipe", "pipe", "ignore"],
		windowsVerbatimArguments: true,
		windowsHide: true,
	});
	started.push(root);
	const exited = once(root, "exit");
	const rootPid = root.pid ?? -1;
	trackWindowsServer(rootPid, logger);
	const [output] = await once(root.stdout ?? root, "data");
	return { root, rootPid, serverPid: Number(String(output)), exited };
}

describe.skipIf(process.platform !== "win32")("MCP server trees on Windows", () => {
	it(`gives a server ${isBun ? "a job" : "no job without bun:ffi"}`, async () => {
		const { rootPid, serverPid } = await startBehindCmd((command) => command);

		const job = takeWindowsServer(rootPid)?.job;

		expect(job?.memberPids().includes(serverPid) ?? false).toBe(isBun);
		job?.close();
		process.kill(isBun ? process.pid : serverPid, isBun ? 0 : "SIGKILL");
		await assertProcessDead(serverPid);
	});

	// Registered only where there is a job: CI counts a skipped test as a failure.
	if (isBun)
		it("keeps a plain child in the job and lets go of one that asks to leave", async () => {
			const folder = makeTempDir(join(tmpdir(), "senpi-10269-"));
			const source = (name: string): string =>
				JSON.stringify(pathToFileURL(resolve("src/modes/rpc/tool-child", name)).href);
			const script = join(folder, "starter.mjs");
			// It starts nothing before it is told to: by then it is in the job.
			writeFileSync(
				script,
				`import { spawn } from "node:child_process";
import { loadKernel32Process, startBreakaway } from ${source("windows-breakaway.ts")};
import { windowsCommandLine } from ${source("windows-command-line.ts")};
process.stdin.once("data", () => {
	const idle = [process.execPath, "-e", ${JSON.stringify(IDLE)}];
	const plain = spawn(idle[0], idle.slice(1), { stdio: "ignore" });
	const away = startBreakaway(loadKernel32Process(), windowsCommandLine(idle), process.env);
	process.stdout.write(plain.pid + " " + away.pid + "\\n");
});`,
			);
			const root = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "inherit"] });
			started.push(root);
			const rootPid = root.pid ?? -1;
			trackWindowsServer(rootPid, logger);
			root.stdin?.write("go\n");
			const [output] = await once(root.stdout ?? root, "data");
			const [plain = -1, away = -1] = String(output).trim().split(" ").map(Number);

			try {
				await reapProcessTree(rootPid, { termWaitMs: 500, killWaitMs: 5_000, logger });

				await assertProcessDead(plain);
				expect(process.kill(away, 0)).toBe(true);
				expect(errors).toEqual([]);
			} finally {
				process.kill(away, "SIGKILL");
			}
		});

	it("ends the server behind a cmd that was ended first, and no other process", async () => {
		const bystander = spawn(process.execPath, ["-e", IDLE], { stdio: "ignore" });
		started.push(bystander);
		const { root, rootPid, serverPid, exited } = await startBehindCmd((command) => command);
		root.kill();
		await exited;
		expect(process.kill(serverPid, 0)).toBe(true);

		await reapProcessTree(rootPid, { termWaitMs: 500, killWaitMs: 5_000, logger });

		expect(errors).toEqual([]);
		await assertProcessDead(serverPid);
		expect(bystander.exitCode).toBeNull();
	});

	it("ends the server behind a cmd that ends by itself", async () => {
		const { rootPid, serverPid, exited } = await startBehindCmd(
			(command) => `start "" /b ${command} & ping -n 3 127.0.0.1 >nul`,
		);
		await exited;
		expect(process.kill(serverPid, 0)).toBe(true);

		await reapProcessTree(rootPid, { termWaitMs: 500, killWaitMs: 5_000, logger });

		expect(errors).toEqual([]);
		await assertProcessDead(serverPid);
	});

	it("leaves nothing of a server behind cmd whose connect times out", async () => {
		const folder = makeTempDir(join(tmpdir(), "senpi-10269-"));
		const { script, pids } = serverIn(folder);
		const connection = new ServerConnection({
			config: normalizeServer({
				command: "cmd",
				args: ["/c", process.execPath, script],
				connectTimeoutMs: 3_000,
			}),
			serverName: "behind-cmd",
			logger: createMcpLogger("behind-cmd", { logDir: folder }),
		});

		await expect(connection.connect()).rejects.toThrow();
		await connection.dispose();

		for (const pid of pids()) await assertProcessDead(pid);
	});
});
