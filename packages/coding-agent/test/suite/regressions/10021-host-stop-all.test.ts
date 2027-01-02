// senpi#10021: an empty generation list is not by itself an idempotent stop.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createHostDaemonPaths, generationPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { readProcessStartTicks } from "../../../src/utils/process-start-identity.ts";
import { readProcessStartTime } from "../../../src/utils/process-identity.ts";
import {
	type HostCliSandbox,
	hostCliSandbox,
	onlyJsonLine,
	runHostCli,
	sweepHostCliSandboxes,
} from "../host-cli-support.ts";

afterEach(sweepHostCliSandboxes);

async function withOwnedChild(use: (pid: number) => Promise<void>): Promise<void> {
	const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
	const exited = once(child, "exit");
	await once(child, "spawn");
	try {
		const pid = child.pid;
		if (pid === undefined) throw new Error("Missing child pid");
		await use(pid);
		expect(child.signalCode).toBeNull();
		expect(child.exitCode).toBeNull();
	} finally {
		child.stdin.end();
		await exited;
	}
}

async function recordExitedProcess(sandbox: HostCliSandbox): Promise<void> {
	const paths = createHostDaemonPaths(sandbox);
	const generation = generationPaths(paths, "ended");
	await mkdir(generation.dir, { recursive: true });
	await withOwnedChild(async (pid) => {
		const processStartTime = await readProcessStartTime(pid);
		expect(processStartTime).toBeDefined();
		await writeFile(paths.pointerFile, JSON.stringify({ instance_id: "ended" }));
		await writeFile(generation.pidFile, JSON.stringify({ pid, processStartTime, socket: sandbox.socket }));
	});
}

describe.skipIf(process.platform === "win32")("empty host stop --all on a Unix socket", () => {
	it.each([
		["missing", []],
		["missing", ["--force", "--json"]],
		["process_gone", ["--force"]],
	] as const)("succeeds without claiming a stop when absent and %s (%j)", async (registration, flags) => {
		const sandbox = await hostCliSandbox("none");
		if (registration === "process_gone") await recordExitedProcess(sandbox);
		const result = await runHostCli(sandbox, ["stop", "--all", ...flags]);
		const payload = onlyJsonLine(result);
		expect(result.exitCode).toBe(0);
		expect(payload).toMatchObject({
			action: "stopped_all",
			stopped: [],
			unproven: [],
			socket: sandbox.socket,
			probe: "absent",
			registration,
		});
		expect(payload).not.toHaveProperty("reason");
		const diagnosis =
			registration === "missing"
				? "No registered host here; nothing was stopped."
				: "The registered process has exited; nothing was stopped.";
		expect(payload.diagnosis).toBe(diagnosis);
		expect(result.stderr.trim()).toBe(flags.some((flag) => flag === "--json") ? "" : diagnosis);
	});

	it.each(["missing", "process_gone"])("refuses a held socket even with registration %s", async (registration) => {
		const sandbox = await hostCliSandbox("held");
		if (registration === "process_gone") await recordExitedProcess(sandbox);
		const server = createServer((client) => client.once("data", () => client.end()));
		server.listen(sandbox.socket);
		await once(server, "listening");
		try {
			const result = await runHostCli(sandbox, ["stop", "--all", "--force", "--json"]);
			expect(result.exitCode).toBe(3);
			expect(onlyJsonLine(result)).toMatchObject({
				action: "refuse",
				reason: "unknown_owner",
				probe: "no_reply",
				registration,
				stopped: [],
				unproven: [],
			});
			expect(server.listening).toBe(true);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it.runIf(process.platform === "linux")(
		"reports the missing registration but refuses while a live child remains",
		async () => {
			const sandbox = await hostCliSandbox("child");
			const generation = generationPaths(createHostDaemonPaths(sandbox), "partial");
			await mkdir(generation.dir, { recursive: true });
			await withOwnedChild(async (pid) => {
				const osStart = readProcessStartTicks(pid);
				expect(osStart).toBeDefined();
				await writeFile(generation.childPidFile, JSON.stringify({ pid, osStart }));
				const result = await runHostCli(sandbox, ["stop", "--all", "--force", "--json"]);
				expect(result.exitCode).toBe(3);
				expect(onlyJsonLine(result)).toMatchObject({
					action: "refuse",
					reason: "unknown_owner",
					probe: "absent",
					registration: "missing",
				});
			});
		},
	);

	it("refuses an unreadable generation even if its pointer is missing", async () => {
		const sandbox = await hostCliSandbox("broken");
		const generation = generationPaths(createHostDaemonPaths(sandbox), "broken");
		await mkdir(generation.dir, { recursive: true });
		await writeFile(generation.pidFile, "{");
		const result = await runHostCli(sandbox, ["stop", "--all", "--json"]);
		expect(result.exitCode).toBe(3);
		expect(onlyJsonLine(result)).toMatchObject({
			action: "refuse",
			reason: "unknown_owner",
			registration: "unreadable",
			probe: "absent",
		});
	});
});
