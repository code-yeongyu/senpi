import { afterEach, describe, expect, it } from "vitest";
import { endpointScratch, sweepEndpointScratches } from "./helpers/rpc-host-endpoint-scratch.ts";
import {
	collectSpawnedHosts,
	processAlive,
	processesUnder,
	reapProcessesUnder,
} from "./helpers/spawned-host-reaper.ts";
import { stopHost } from "../src/modes/rpc/host-stop.ts";
import { socketAnswers, startEnsure, waitForExit } from "./helpers/host-ensure-orphan.ts";

afterEach(async () => {
	await sweepEndpointScratches();
});

describe("foreign holder of the startup pipe", () => {
	it("documents that a starter child holding the pipe keeps the unregistered host alive", async () => {
		const qa = endpointScratch("orphan-leak");
		const ensure = startEnsure(qa, "before-pid-file", { hook: "leak-pipe" });
		let helperPid: number | undefined;
		try {
			const leaked = await ensure.waitFor(/HOOK leaked (\d+)/);
			helperPid = Number(leaked.match(/leaked (\d+)/)?.[1]);
			await ensure.waitFor(/READY/);
			const supervisor = processesUnder(qa.root).find((pid) => pid !== ensure.child.pid);
			expect(supervisor).toBeDefined();
			const before = collectSpawnedHosts({ roots: [qa.root] }).filter((pid) => pid !== ensure.child.pid);
			ensure.child.kill("SIGKILL");
			await ensure.exited;
			expect(await socketAnswers(qa.legacy, 20_000)).toBe(true);
			const alive = before.filter(processAlive);
			expect(alive.length).toBeGreaterThanOrEqual(1);
			const stop = await stopHost({ socket: qa.legacy, agentDir: qa.agentDir, force: true });
			expect(stop).toMatchObject({ action: "refuse", reason: "unknown_owner" });
			expect(alive.filter(processAlive).length).toBeGreaterThanOrEqual(1);
			process.kill(helperPid, "SIGKILL");
			for (const pid of before) expect(await waitForExit(pid, 15_000)).toBe(true);
			for (const pid of processesUnder(qa.root)) {
				if (pid === ensure.child.pid) continue;
				expect(await waitForExit(pid, 5_000)).toBe(true);
			}
		} finally {
			ensure.child.kill("SIGKILL");
			if (helperPid !== undefined) {
				try {
					process.kill(helperPid, "SIGKILL");
				} catch {}
			}
			await reapProcessesUnder(qa.root).catch(() => {});
		}
	});
});
