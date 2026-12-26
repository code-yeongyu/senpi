import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePidFileOwnership } from "../../../src/modes/rpc/host-ensure-stop.ts";
import { processIsLive, processIsRunning, readProcessStartTime } from "../../../src/utils/process-identity.ts";

const parents: ReturnType<typeof spawn>[] = [];
afterEach(async () => {
	for (const parent of parents.splice(0)) {
		const exited = once(parent, "exit");
		parent.kill("SIGKILL");
		await exited;
	}
});

/** A process whose parent never collects it, as process 1 of a container without an init. */
async function childOfAParentThatNeverCollects(): Promise<number> {
	const parent = spawn("bash", ["-c", "sleep 600 & echo $!; exec sleep 600"], { stdio: ["ignore", "pipe", "ignore"] });
	parents.push(parent);
	const [line] = await once(parent.stdout, "data");
	return Number(String(line).trim());
}

describe.skipIf(process.platform === "win32")("the owner of a pid file that ended uncollected", () => {
	it("is gone, though its pid still answers", async () => {
		const pid = await childOfAParentThatNeverCollects();
		const pidFile = { pid, processStartTime: (await readProcessStartTime(pid)) ?? "" };
		expect(await resolvePidFileOwnership(pidFile)).toBe("owns");

		process.kill(pid, "SIGKILL");
		await expect.poll(() => processIsRunning(pid)).toBe(false);

		expect(processIsLive(pid)).toBe(true);
		expect(await resolvePidFileOwnership(pidFile)).toBe("gone");
	});
});
