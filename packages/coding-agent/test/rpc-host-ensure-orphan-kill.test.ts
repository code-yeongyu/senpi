import { afterEach, describe, expect, it } from "vitest";
import { endpointScratch, sweepEndpointScratches } from "./helpers/rpc-host-endpoint-scratch.ts";
import { collectSpawnedHosts, processesUnder, reapProcessesUnder } from "./helpers/spawned-host-reaper.ts";
import { stopHost } from "../src/modes/rpc/host-stop.ts";
import { readHostRegistration } from "../src/modes/rpc/host-daemon-registration.ts";
import { createHostDaemonPaths } from "../src/modes/rpc/host-daemon-paths.ts";
import { socketAnswers, startEnsure, waitForExit } from "./helpers/host-ensure-orphan.ts";

afterEach(async () => {
	await sweepEndpointScratches();
});

const killCases: ReadonlyArray<{ readonly name: string; readonly mode: string; readonly hook?: string }> = [
	{ name: "before-spawn", mode: "normal", hook: "before-spawn" },
	{ name: "before-start-time", mode: "before-start-time" },
	{ name: "before-intent2", mode: "normal", hook: "before-intent2" },
	{ name: "before-pid-file", mode: "before-pid-file" },
	{ name: "before-pointer", mode: "normal", hook: "before-pointer" },
	{ name: "before-report", mode: "normal", hook: "before-report" },
	{ name: "after-report", mode: "normal", hook: "after-report" },
];

describe("ensure killed before registration report", () => {
	for (const item of killCases) {
		it(`host does not outlive ensure killed at ${item.name}`, async () => {
			const qa = endpointScratch("orphan-kill-" + item.name);
			const ensure = startEnsure(qa, item.mode, { hook: item.hook });
			try {
				await ensure.waitFor(/READY|HOOK /);
				const registration = await readHostRegistration(
					createHostDaemonPaths({ socket: qa.legacy, agentDir: qa.agentDir }),
				);
				const before = collectSpawnedHosts({ roots: [qa.root] }).filter((pid) => pid !== ensure.child.pid);
				ensure.child.kill("SIGKILL");
				await ensure.exited;
				if (item.name === "after-report") {
					expect(registration).toBeDefined();
					expect(await socketAnswers(qa.legacy, 20_000)).toBe(true);
					expect(before.length).toBeGreaterThanOrEqual(1);
					expect(await stopHost({ socket: qa.legacy, agentDir: qa.agentDir, force: true })).toMatchObject({
						action: "stopped",
					});
				}
				for (const pid of before) expect(await waitForExit(pid, 15_000)).toBe(true);
				for (const pid of processesUnder(qa.root)) {
					if (pid === ensure.child.pid) continue;
					expect(await waitForExit(pid, 5_000), `leftover pid ${pid}`).toBe(true);
				}
			} finally {
				ensure.child.kill("SIGKILL");
				await reapProcessesUnder(qa.root).catch(() => {});
			}
		});
	}

	it("a host registered before the report line is stoppable in that instant", async () => {
		const qa = endpointScratch("orphan-stop-window");
		const ensure = startEnsure(qa, "normal", { hook: "before-report" });
		try {
			await ensure.waitFor(/HOOK before-report/);
			const registration = await readHostRegistration(
				createHostDaemonPaths({ socket: qa.legacy, agentDir: qa.agentDir }),
			);
			const pids = collectSpawnedHosts({ roots: [qa.root] }).filter((pid) => pid !== ensure.child.pid);
			const answered = await socketAnswers(qa.legacy, 20_000);
			const stopped = await stopHost({ socket: qa.legacy, agentDir: qa.agentDir, force: true });
			expect(registration).toBeDefined();
			expect(stopped).toMatchObject({ action: "stopped" });
			ensure.child.kill("SIGKILL");
			await ensure.exited;
			for (const pid of pids) expect(await waitForExit(pid, 15_000), `pid ${pid} answered=${answered}`).toBe(true);
			for (const pid of processesUnder(qa.root)) {
				if (pid === ensure.child.pid) continue;
				expect(await waitForExit(pid, 5_000)).toBe(true);
			}
		} finally {
			ensure.child.kill("SIGKILL");
			await reapProcessesUnder(qa.root).catch(() => {});
		}
	});
});
