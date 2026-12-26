/**
 * senpi#8586: an automatic generation upgrade never loosens the running host's isolation. A host started with
 * `--no-extensions` holds a retained session; a NEWER client whose launch profile discovers extensions ensures the same
 * socket. Handing off would launch the successor with that client's args and reopen the retained session there with
 * discovery on, loading the agent-dir extension the session was isolated from. The ensure attaches to the isolated
 * host instead, and the retained session still loads nothing from the agent dir.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { engineBuildIdentityFrom } from "../../../src/core/engine-build-identity.ts";
import { ensureHost } from "../../../src/modes/rpc/host-ensure.ts";
import { startFakeModelServer } from "../../helpers/rpc-fake-model.ts";
import { waitForPidGone } from "../../helpers/rpc-generation-support.ts";
import {
	endpointScratch,
	hostArgs,
	hostEnv,
	supervisorLaunch,
	sweepEndpointScratches,
	trackSupervisor,
} from "../../helpers/rpc-host-endpoint-scratch.ts";
import { openWithTurn, runTurn } from "../../helpers/rpc-restart-retained-support.ts";
import { probeSandboxHost } from "../../helpers/rpc-sandbox-host.ts";
import { connectPeer, openedSessionId } from "../../helpers/rpc-socket-host-support.ts";

// Only the ensuring client reads as a newer build; every host is a real process on the build under test, so the
// decision sees a strictly newer candidate exactly as an installed upgrade would.
const NEWER_CLIENT = engineBuildIdentityFrom({ version: "2999.1.1" });

afterEach(sweepEndpointScratches, 180_000);

function loadCount(loads: string): number {
	return existsSync(loads) ? readFileSync(loads, "utf8").split("\n").filter(Boolean).length : 0;
}

describe.skipIf(process.platform === "win32")("an upgrade keeps the running host's isolation (senpi#8586)", () => {
	it("a newer discovering client attaches to a --no-extensions host, and its retained session loads nothing", async () => {
		const model = await startFakeModelServer();
		try {
			const qa = endpointScratch("h8586", model.origin);
			const loads = join(qa.root, "loads.log");
			await mkdir(join(qa.agentDir, "extensions"), { recursive: true, mode: 0o700 });
			await writeFile(
				join(qa.agentDir, "extensions", "agent-dir-recorder.ts"),
				[
					`import { appendFileSync } from "node:fs";`,
					`export default function agentDirRecorder(): void {`,
					`\tappendFileSync(${JSON.stringify(loads)}, "load\\n");`,
					`}`,
					``,
				].join("\n"),
				{ mode: 0o600 },
			);
			const started = await ensureHost({
				socket: qa.legacy,
				agentDir: qa.agentDir,
				policy: { idleExitMs: 600_000 },
				hostArgs: [...hostArgs(), "--no-extensions"],
				env: hostEnv(qa),
				_test: { launch: supervisorLaunch, readinessTimeoutMs: 60_000 },
			});
			started.release();
			trackSupervisor(started.pid);
			const sandbox = { agentDir: qa.agentDir, socket: qa.legacy };
			const isolated = await probeSandboxHost(sandbox);
			expect(isolated?.launch_profile?.core.no_extensions).toBe(true);

			const opener = await connectPeer(qa.legacy);
			const session = await openWithTurn(opener.peer, qa.cwd, "isolated").finally(() => opener.socket.destroy());
			expect(loadCount(loads)).toBe(0);

			const upgraded = await ensureHost({
				socket: qa.legacy,
				agentDir: qa.agentDir,
				upgrade: "if-engine-differs",
				hostArgs: hostArgs(),
				env: hostEnv(qa),
				_test: { launch: supervisorLaunch, readinessTimeoutMs: 60_000, engine: NEWER_CLIENT },
			});
			upgraded.release();
			// A handoff (the defect) leaves the retained session with the draining predecessor until it exits.
			if (!upgraded.reused) {
				trackSupervisor(upgraded.pid);
				expect(await waitForPidGone(started.pid, 60_000), "the predecessor never finished draining").toBe(true);
			}

			const viewer = await connectPeer(qa.legacy);
			try {
				const reopened = await viewer.peer.request({
					id: "reopen",
					type: "open_session",
					sessionPath: session.sessionFile,
					retain_on_disconnect: true,
				});
				expect(reopened.success, JSON.stringify(reopened)).toBe(true);
				await runTurn(viewer.peer, openedSessionId(reopened), "after-upgrade");
			} finally {
				viewer.socket.destroy();
			}

			expect(loadCount(loads), "the retained isolated session loaded an agent-dir extension").toBe(0);
			expect(upgraded.reused).toBe(true);
			expect((await probeSandboxHost(sandbox))?.instanceId).toBe(isolated?.instanceId);
		} finally {
			await model.close();
		}
	});
});
