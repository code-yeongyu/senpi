import { afterEach, describe, expect, it } from "vitest";
import { endpointScratch, sweepEndpointScratches } from "./helpers/rpc-host-endpoint-scratch.ts";
import { collectSpawnedHosts, processesUnder, reapProcessesUnder } from "./helpers/spawned-host-reaper.ts";
import { stopHost } from "../src/modes/rpc/host-stop.ts";
import { readHostRegistration } from "../src/modes/rpc/host-daemon-registration.ts";
import { createHostDaemonPaths } from "../src/modes/rpc/host-daemon-paths.ts";
import { processIsLive } from "../src/utils/process-identity.ts";
import { startEnsure, waitForExit } from "./helpers/host-ensure-orphan.ts";

afterEach(async () => {
	await sweepEndpointScratches();
});

describe("ensure registration invariants", () => {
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
