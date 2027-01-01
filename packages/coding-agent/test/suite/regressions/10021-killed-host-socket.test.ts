// senpi#10021: a refused socket can outlive the supervisor and the host it served.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { createHostDaemonPaths, generationPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { readProcessStartTime } from "../../../src/utils/process-identity.ts";
import { killEndpointUnclean, removeInternalDirs } from "../../helpers/rpc-host-endpoints.ts";
import { refusingSocket } from "../../helpers/rpc-host-gc-fixtures.ts";
import { probeSandboxHost } from "../../helpers/rpc-sandbox-host.ts";
import {
	type HostCliSandbox,
	hostCliSandbox,
	onlyJsonLine,
	runHostCli,
	sweepHostCliSandboxes,
} from "../host-cli-support.ts";

afterEach(sweepHostCliSandboxes);

async function killedHost() {
	const sandbox = await hostCliSandbox("kill");
	const started = await runHostCli(sandbox, ["ensure", "--json"]);
	expect(started.exitCode).toBe(0);
	const { pid, instanceId } = onlyJsonLine(started);
	expect(sandbox.ownedPids).toContain(pid);
	const death = await killEndpointUnclean(sandbox.socket, sandbox.agentDir);
	await removeInternalDirs(death.internalDirs);
	expect(death.supervisorPid).toBe(pid);
	expect(death.instanceId).toBe(instanceId);
	const before = await lstat(sandbox.socket);
	expect(before.isSocket()).toBe(true);
	return { sandbox, death, before };
}

async function withProcess(check: (pid: number, processStartTime: string) => Promise<void>) {
	const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
	const exited = once(child, "exit");
	await once(child, "spawn");
	try {
		const pid = child.pid;
		if (pid === undefined) throw new Error("no child pid");
		const start = await readProcessStartTime(pid);
		if (!start) throw new Error("no child start time");
		await check(pid, start);
		expect(child.exitCode).toBeNull();
		expect(child.signalCode).toBeNull();
	} finally {
		child.stdin.end();
		await exited;
	}
}

async function deadRecord(sandbox: HostCliSandbox, id: string, omitStart = false) {
	const paths = createHostDaemonPaths(sandbox);
	const generation = generationPaths(paths, id);
	await mkdir(generation.dir, { recursive: true });
	await withProcess(async (pid, start) => {
		await writeFile(
			generation.pidFile,
			JSON.stringify({
				instance_id: id,
				socket: sandbox.socket,
				pid,
				processStartTime: omitStart ? null : start,
			}),
		);
		await writeFile(generation.childPidFile, JSON.stringify({ pid, processStartTime: start }));
	});
	await writeFile(paths.pointerFile, JSON.stringify({ instance_id: id }));
	return generation;
}

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("stop --all after SIGKILL", () => {
	it("keeps the killed host's socket until the next normal start", async () => {
		const { sandbox, death, before } = await killedHost();
		const result = await runHostCli(sandbox, ["stop", "--all"]);
		expect(result.exitCode).toBe(0);
		const sentence = "The registered host has ended; its socket file was left behind.";
		expect(onlyJsonLine(result)).toMatchObject({
			action: "stopped_all",
			stopped: [],
			unproven: [],
			socket: sandbox.socket,
			probe: "unreachable",
			registration: "process_gone",
			diagnosis: sentence,
		});
		expect(result.stderr.trim()).toBe(sentence);
		expect(await lstat(sandbox.socket)).toMatchObject({ dev: before.dev, ino: before.ino });

		const next = await runHostCli(sandbox, ["ensure", "--json"]);
		expect(next.exitCode).toBe(0);
		const restarted = onlyJsonLine(next);
		expect(restarted.action).toBe("start");
		expect(restarted.instanceId).not.toBe(death.instanceId);
		expect((await probeSandboxHost(sandbox))?.instanceId).toBe(restarted.instanceId);
	});

	it("refuses a foreign process at the recorded pid even with force", async () => {
		await withProcess(async (pid) => {
			const { sandbox, death, before } = await killedHost();
			const { pidFile } = generationPaths(createHostDaemonPaths(sandbox), death.instanceId);
			const original = await readFile(pidFile, "utf8");
			const record = JSON.parse(original);
			// Start times have whole seconds, so the host and this process can share theirs.
			const processStartTime = "Thu Jan  1 00:00:00 1970 UTC";
			await writeFile(pidFile, JSON.stringify({ ...record, pid, processStartTime }));
			try {
				const result = await runHostCli(sandbox, ["stop", "--all", "--force", "--json"]);
				expect(result.exitCode).toBe(3);
				expect(onlyJsonLine(result)).toMatchObject({
					action: "refuse",
					reason: "unknown_owner",
					stopped: [],
					registration: "identity_changed",
				});
				expect(await lstat(sandbox.socket)).toMatchObject({ dev: before.dev, ino: before.ino });
			} finally {
				await writeFile(pidFile, original);
			}
		});
	});

	it.each([
		"none",
		"all_dead",
		"missing_start",
		"invalid_start",
		"live_child",
		"no_child_record",
		"regular_file",
	] as const)("requires every generation and an actual socket: %s", async (scenario) => {
		const sandbox = await hostCliSandbox("left");
		if (scenario === "regular_file") await writeFile(sandbox.socket, "not a socket");
		else await refusingSocket(sandbox.socket);
		const check = async () => {
			const result = await runHostCli(sandbox, ["stop", "--all", "--force", "--json"]);
			const success = scenario === "all_dead";
			expect(result.exitCode).toBe(success ? 0 : 3);
			expect(onlyJsonLine(result)).toMatchObject(
				success
					? { action: "stopped_all", stopped: [], unproven: [], registration: "process_gone" }
					: { action: "refuse", reason: "unknown_owner", stopped: [] },
			);
		};
		if (scenario === "none") return check();
		const older = await deadRecord(sandbox, "older", scenario === "missing_start");
		if (scenario === "invalid_start") {
			const record = JSON.parse(await readFile(older.pidFile, "utf8"));
			await writeFile(older.pidFile, JSON.stringify({ ...record, processStartTime: "not-a-start" }));
		}
		if (scenario === "no_child_record") await rm(older.childPidFile);
		await deadRecord(sandbox, "current");
		if (scenario !== "live_child") return check();
		await withProcess(async (pid, start) => {
			await writeFile(older.childPidFile, JSON.stringify({ pid, processStartTime: start }));
			await check();
		});
	});

	it.runIf(process.platform === "linux" && process.getuid?.() !== 0)(
		"never converts a permission denial to success",
		async () => {
			const sandbox = await hostCliSandbox("perm");
			await refusingSocket(sandbox.socket);
			await deadRecord(sandbox, "ended");
			await chmod(sandbox.socket, 0);
			try {
				const result = await runHostCli(sandbox, ["stop", "--all", "--json"]);
				expect(result.exitCode).toBe(3);
				expect(onlyJsonLine(result)).toMatchObject({
					action: "refuse",
					probe: "unreachable",
					registration: "process_gone",
				});
			} finally {
				await chmod(sandbox.socket, 0o600);
			}
		},
	);
});
