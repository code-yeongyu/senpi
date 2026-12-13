/**
 * senpi#8586: replacing an UNRESPONSIVE host inherits its isolation. A host started with `--no-extensions` holds a
 * retained session; its child is stopped so its supervisor reports it unresponsive; a NEWER client whose own args
 * discover extensions ensures the socket. The replacement must start the successor without discovery anyway, because
 * the dead host's recorded launch profile says so, and the retained session reopened there loads nothing from the
 * agent dir.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { engineBuildIdentityFrom } from "../../../src/core/engine-build-identity.ts";
import { CHILD_PROBE_MS_ENV } from "../../../src/modes/rpc/host-child-health.ts";
import { ensureHost } from "../../../src/modes/rpc/host-ensure.ts";
import { observeProtocolInfo } from "../../../src/modes/rpc/host-probe.ts";
import { startFakeModelServer } from "../../helpers/rpc-fake-model.ts";
import { processAlive } from "../../helpers/rpc-generation-support.ts";
import {
	endpointScratch,
	hostArgs,
	hostChildren,
	hostEnv,
	supervisorLaunch,
	sweepEndpointScratches,
	trackSupervisor,
} from "../../helpers/rpc-host-endpoint-scratch.ts";
import { openWithTurn, runTurn } from "../../helpers/rpc-restart-retained-support.ts";
import { connectPeer, openedSessionId } from "../../helpers/rpc-socket-host-support.ts";

const NEWER_CLIENT = engineBuildIdentityFrom({ version: "2999.1.1" });
const stopped: number[] = [];
const savedKeyRoot = process.env.SENPI_RPC_KEY_ROOT;

afterEach(async () => {
	for (const pid of stopped.splice(0)) if (processAlive(pid)) process.kill(pid, "SIGCONT");
	if (savedKeyRoot === undefined) delete process.env.SENPI_RPC_KEY_ROOT;
	else process.env.SENPI_RPC_KEY_ROOT = savedKeyRoot;
	await sweepEndpointScratches();
}, 180_000);

function loadCount(loads: string): number {
	return existsSync(loads) ? readFileSync(loads, "utf8").split("\n").filter(Boolean).length : 0;
}

async function untilUnresponsive(socket: string, budgetMs: number): Promise<boolean> {
	const deadline = Date.now() + budgetMs;
	while (Date.now() < deadline) {
		if ((await observeProtocolInfo(socket, 1_000))?.lifecycle === "unresponsive") return true;
	}
	return false;
}

describe.skipIf(process.platform === "win32")("replacing an unresponsive host keeps its isolation (senpi#8586)", () => {
	it.each([
		["without --no-extensions", false],
		["naming an extension of its own", true],
	] as const)(
		"a newer client %s replaces an unresponsive --no-extensions host, and its retained session loads nothing",
		async (_label, namesExtension) => {
			const model = await startFakeModelServer();
			try {
				const qa = endpointScratch("u8586", model.origin);
				// The probes below prove the host from the agent dir it publishes its key under.
				process.env.SENPI_RPC_KEY_ROOT = qa.agentDir;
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
				// The extension only the replacing client names: it must never load into the isolated host's sessions.
				const named = join(qa.root, "named-recorder.ts");
				const namedLoads = join(qa.root, "named-loads.log");
				await writeFile(
					named,
					[
						`import { appendFileSync } from "node:fs";`,
						`export default function namedRecorder(): void {`,
						`\tappendFileSync(${JSON.stringify(namedLoads)}, "load\\n");`,
						`}`,
						``,
					].join("\n"),
					{ mode: 0o600 },
				);
				const env = { ...hostEnv(qa), [CHILD_PROBE_MS_ENV]: "100" };
				const started = await ensureHost({
					socket: qa.legacy,
					agentDir: qa.agentDir,
					policy: { idleExitMs: 600_000 },
					hostArgs: [...hostArgs(), "--no-extensions"],
					env,
					_test: { launch: supervisorLaunch, readinessTimeoutMs: 60_000 },
				});
				started.release();
				trackSupervisor(started.pid);
				const opener = await connectPeer(qa.legacy);
				const session = await openWithTurn(opener.peer, qa.cwd, "isolated").finally(() => opener.socket.destroy());
				expect(loadCount(loads)).toBe(0);

				// Targeted fault: the stopped child still accepts on its socket and never answers.
				for (const child of hostChildren(started.pid)) {
					process.kill(child, "SIGSTOP");
					stopped.push(child);
				}
				expect(await untilUnresponsive(qa.legacy, 15_000), "the host was never reported unresponsive").toBe(true);

				const replaced = await ensureHost({
					socket: qa.legacy,
					agentDir: qa.agentDir,
					policy: { idleExitMs: 600_000 },
					hostArgs: namesExtension ? hostArgs(named) : hostArgs(),
					env,
					_test: { launch: supervisorLaunch, readinessTimeoutMs: 60_000, engine: NEWER_CLIENT },
				});
				replaced.release();
				trackSupervisor(replaced.pid);
				expect(replaced.reused).toBe(false);
				const successor = await observeProtocolInfo(qa.legacy, 5_000);
				expect(successor?.lifecycle).toBe("ready");
				expect(successor?.launch_profile?.core.no_extensions).toBe(true);
				expect(successor?.launch_profile?.core.extensions).toEqual([]);

				const viewer = await connectPeer(qa.legacy);
				try {
					const reopened = await viewer.peer.request({
						id: "reopen",
						type: "open_session",
						sessionPath: session.sessionFile,
						retain_on_disconnect: true,
					});
					expect(reopened.success, JSON.stringify(reopened)).toBe(true);
					await runTurn(viewer.peer, openedSessionId(reopened), "after-replacement");
				} finally {
					viewer.socket.destroy();
				}
				expect(loadCount(loads), "the retained isolated session loaded an agent-dir extension").toBe(0);
				expect(loadCount(namedLoads), "the retained isolated session loaded the replacing client's extension").toBe(
					0,
				);
			} finally {
				await model.close();
			}
		},
	);

	// The recorded extension set is handed over, not dropped: a host recorded with A, replaced by a client naming B,
	// reopens its retained session with A (loaded exactly once there) and never B.
	it("a host recorded with extension A, replaced by a client naming extension B, loads A exactly once and B never", async () => {
		const model = await startFakeModelServer();
		try {
			const qa = endpointScratch("x8586", model.origin);
			process.env.SENPI_RPC_KEY_ROOT = qa.agentDir;
			const recorder = async (name: string) => {
				const file = join(qa.root, `${name}-recorder.ts`);
				const log = join(qa.root, `${name}-loads.log`);
				await writeFile(
					file,
					[
						`import { appendFileSync } from "node:fs";`,
						`export default function recorder(): void {`,
						`\tappendFileSync(${JSON.stringify(log)}, "load\\n");`,
						`}`,
						``,
					].join("\n"),
					{ mode: 0o600 },
				);
				return { file, log };
			};
			const a = await recorder("a");
			const b = await recorder("b");
			const env = { ...hostEnv(qa), [CHILD_PROBE_MS_ENV]: "100" };
			const started = await ensureHost({
				socket: qa.legacy,
				agentDir: qa.agentDir,
				policy: { idleExitMs: 600_000 },
				hostArgs: [...hostArgs(a.file), "--no-extensions"],
				env,
				_test: { launch: supervisorLaunch, readinessTimeoutMs: 60_000 },
			});
			started.release();
			trackSupervisor(started.pid);
			const opener = await connectPeer(qa.legacy);
			const session = await openWithTurn(opener.peer, qa.cwd, "isolated").finally(() => opener.socket.destroy());
			const aBefore = loadCount(a.log);
			expect(aBefore, "the isolated host never loaded its own extension").toBeGreaterThan(0);

			for (const child of hostChildren(started.pid)) {
				process.kill(child, "SIGSTOP");
				stopped.push(child);
			}
			expect(await untilUnresponsive(qa.legacy, 15_000), "the host was never reported unresponsive").toBe(true);

			const replaced = await ensureHost({
				socket: qa.legacy,
				agentDir: qa.agentDir,
				policy: { idleExitMs: 600_000 },
				hostArgs: hostArgs(b.file),
				env,
				_test: { launch: supervisorLaunch, readinessTimeoutMs: 60_000, engine: NEWER_CLIENT },
			});
			replaced.release();
			trackSupervisor(replaced.pid);
			expect(replaced.reused).toBe(false);

			const viewer = await connectPeer(qa.legacy);
			try {
				const reopened = await viewer.peer.request({
					id: "reopen",
					type: "open_session",
					sessionPath: session.sessionFile,
					retain_on_disconnect: true,
				});
				expect(reopened.success, JSON.stringify(reopened)).toBe(true);
				await runTurn(viewer.peer, openedSessionId(reopened), "after-replacement");
			} finally {
				viewer.socket.destroy();
			}
			expect(
				loadCount(a.log) - aBefore,
				"the retained session did not load the recorded extension exactly once",
			).toBe(1);
			expect(loadCount(b.log), "the retained session loaded the replacing client's extension").toBe(0);
		} finally {
			await model.close();
		}
	});
});
