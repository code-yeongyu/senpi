import { type ChildProcess, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHostDaemonPaths, generationPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { writeDrainRequest } from "../../../src/modes/rpc/host-stop-intent.ts";
import { observeSupervisor } from "../../helpers/observed-supervisor.ts";
import { openedSessionId, processAlive } from "../../helpers/rpc-generation-support.ts";
import type { HandoverRig } from "../../helpers/rpc-idle-handover-support.ts";
import { OverlapLane } from "./8345-drain-overlap-support.ts";

// senpi#8453: `process.exit()` waits for Node's thread pool, so one file operation that never returns (a dead network
// mount) kept a host that had finished its shutdown alive for ever, and its supervisor with it. A FIFO without a
// writer stands for that operation. Real supervisor, real host.
describe.skipIf(process.platform === "win32")("a host that has finished its shutdown ends (senpi#8453)", () => {
	const lane = new OverlapLane();
	let host: HandoverRig;
	let supervisor: ChildProcess;
	beforeEach(async () => {
		const observed = await observeSupervisor(
			() => lane.start("8453"),
			(started) => started.host.firstPid,
		);
		host = observed.started.host;
		supervisor = observed.supervisor;
	}, 240_000);
	afterEach(() => lane.cleanup(), 120_000);

	it("although a file operation of one of its sessions never returns", async () => {
		const fifo = join(host.qa.root, "nobody-writes");
		const held = join(host.qa.root, "held");
		execFileSync("mkfifo", [fifo]);
		await mkdir(join(host.qa.agentDir, "extensions"), { recursive: true });
		await writeFile(
			join(host.qa.agentDir, "extensions", "hold.ts"),
			`import fs from "node:fs";
export default function () {
	fs.open(${JSON.stringify(fifo)}, "r", () => {});
	fs.writeFileSync(${JSON.stringify(held)}, String(process.pid));
}`,
		);
		const peer = await lane.connect(host);
		const sessionId = openedSessionId(await peer.request({ id: "open", type: "open_session", cwd: host.qa.cwd }));
		const hostPid = Number(await readFile(held, "utf8"));
		await peer.request({ id: "close", type: "close_session", sessionId });

		const exited = once(supervisor, "exit", { signal: AbortSignal.timeout(20_000) });
		const paths = createHostDaemonPaths({ socket: host.qa.socket, agentDir: host.qa.agentDir });
		await writeDrainRequest(generationPaths(paths, host.instanceId).drainRequestFile, {
			sender: { pid: process.pid, kind: "stop" },
			reason: "operator_drain",
		});

		expect(await exited).toEqual([0, null]);
		expect(processAlive(hostPid)).toBe(false);
	});
});
