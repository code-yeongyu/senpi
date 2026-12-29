import { existsSync, watch } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { endpointScratch, sweepEndpointScratches } from "./helpers/rpc-host-endpoint-scratch.ts";
import { collectSpawnedHosts, processesUnder, reapProcessesUnder } from "./helpers/spawned-host-reaper.ts";
import { ensureHost } from "../src/modes/rpc/host-ensure.ts";
import { stopHost } from "../src/modes/rpc/host-stop.ts";
import { readHostRegistration } from "../src/modes/rpc/host-daemon-registration.ts";
import { createHostDaemonPaths } from "../src/modes/rpc/host-daemon-paths.ts";
import { processIsLive } from "../src/utils/process-identity.ts";
import { startEnsure, waitForExit } from "./helpers/host-ensure-orphan.ts";

afterEach(async () => {
	await sweepEndpointScratches();
});

/** Closes its end of the startup pipe at once, and ends with a reason as soon as it is registered. */
const DYING_SUPERVISOR = `
const fs = require("node:fs");
const path = require("node:path");
fs.closeSync(16);
const dir = process.env.SENPI_RPC_HOST_DAEMON_DIR;
fs.writeFileSync(path.join(dir, "pipe-closed"), "");
const endOnceRegistered = () => {
	if (!fs.existsSync(path.join(dir, "host.pid"))) return;
	process.stderr.write("the supervisor could not bind its socket\\n");
	process.exit(3);
};
fs.watch(dir, endOnceRegistered);
endOnceRegistered();
`;

function fileAppears(path: string): Promise<void> {
	return new Promise((resolve) => {
		const check = () => {
			if (!existsSync(path)) return;
			watcher.close();
			resolve();
		};
		const watcher = watch(dirname(path), check);
		check();
	});
}

describe("ensure registration invariants", () => {
	it("names the supervisor's own reason when it dies between the registration and the report", async () => {
		const qa = endpointScratch("orphan-dying-supervisor");
		const { dir } = createHostDaemonPaths({ socket: qa.legacy, agentDir: qa.agentDir });
		const started = ensureHost({
			socket: qa.legacy,
			agentDir: qa.agentDir,
			_test: {
				readinessTimeoutMs: 20_000,
				launch: () => ({ command: process.execPath, args: ["-e", DYING_SUPERVISOR], reportsStartup: true }),
				beforePidFileWrite: () => fileAppears(join(dir, "pipe-closed")),
			},
		});

		await expect(started).rejects.toThrow(/exit(ed)?.*3[\s\S]*the supervisor could not bind its socket/);
		expect(
			await readHostRegistration(createHostDaemonPaths({ socket: qa.legacy, agentDir: qa.agentDir })),
		).toBeUndefined();
	});

	it("normal ensure registers and leaves a proved-stoppable host", async () => {
		const qa = endpointScratch("orphan-normal");
		const ensure = startEnsure(qa, "normal");
		try {
			const line = await ensure.waitFor(/RESULT /);
			const pid = (JSON.parse(line.slice("RESULT ".length)) as { pid: number }).pid;
			expect(processIsLive(pid)).toBe(true);
			expect(
				await readHostRegistration(createHostDaemonPaths({ socket: qa.legacy, agentDir: qa.agentDir })),
			).toBeDefined();
			expect(await stopHost({ socket: qa.legacy, agentDir: qa.agentDir, force: true })).toMatchObject({
				action: "stopped",
			});
			expect(await waitForExit(pid, 15_000)).toBe(true);
		} finally {
			await stopHost({ socket: qa.legacy, agentDir: qa.agentDir, force: true }).catch(() => {});
			await reapProcessesUnder(qa.root).catch(() => {});
		}
	});

	it("disk full at registration stops the unregistered host and recovers", async () => {
		const qa = endpointScratch("orphan-diskfull");
		const failed = startEnsure(qa, "normal", { hook: "disk-full" });
		try {
			const exit = await failed.exited;
			expect(exit.code).not.toBe(0);
			expect(failed.lines.join("\n") + failed.stderr()).toMatch(/ENOSPC|no space left/);
			expect(processesUnder(qa.root).filter((pid) => pid !== failed.child.pid)).toEqual([]);
			expect(
				await readHostRegistration(createHostDaemonPaths({ socket: qa.legacy, agentDir: qa.agentDir })),
			).toBeUndefined();
		} finally {
			await reapProcessesUnder(qa.root).catch(() => {});
		}
		const recovered = startEnsure(qa, "normal");
		try {
			const line = await recovered.waitFor(/RESULT /);
			const pid = (JSON.parse(line.slice("RESULT ".length)) as { pid: number }).pid;
			expect(await stopHost({ socket: qa.legacy, agentDir: qa.agentDir, force: true })).toMatchObject({
				action: "stopped",
			});
			expect(await waitForExit(pid, 15_000)).toBe(true);
		} finally {
			await reapProcessesUnder(qa.root).catch(() => {});
		}
	});

	it("a later ensure starts after ensure was killed before registration", async () => {
		const qa = endpointScratch("orphan-recover");
		const killed = startEnsure(qa, "before-start-time");
		try {
			await killed.waitFor(/READY/);
			const before = collectSpawnedHosts({ roots: [qa.root] }).filter((pid) => pid !== killed.child.pid);
			killed.child.kill("SIGKILL");
			await killed.exited;
			for (const pid of before) expect(await waitForExit(pid, 15_000)).toBe(true);
		} finally {
			await reapProcessesUnder(qa.root).catch(() => {});
		}
		const recovered = startEnsure(qa, "normal");
		try {
			const line = await recovered.waitFor(/RESULT /);
			const pid = (JSON.parse(line.slice("RESULT ".length)) as { pid: number }).pid;
			expect(await stopHost({ socket: qa.legacy, agentDir: qa.agentDir, force: true })).toMatchObject({
				action: "stopped",
			});
			expect(await waitForExit(pid, 15_000)).toBe(true);
		} finally {
			await reapProcessesUnder(qa.root).catch(() => {});
		}
	});
});
