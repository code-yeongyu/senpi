import { stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stopAllHosts, stopHost } from "../../../src/modes/rpc/host-stop.ts";
import {
	ensureSupervised,
	expectGoneWithin,
	generationDir,
	processAlive,
	registeredSupervisor,
	removeSupervisedScratches,
	type SupervisedScratch,
	supervisedScratch,
	terminalRecords,
	writeGenerationFile,
} from "../../helpers/rpc-supervised-host.ts";

// senpi#8595: macOS lets a sandboxed process signal only its own sandbox, so `host stop` from a second launch got
// EPERM and left everything running. The supervisor is real here; only this process's own SIGTERM is refused.
afterEach(async () => {
	vi.restoreAllMocks();
	await removeSupervisedScratches();
});

const NO_STALL_ENV = { SENPI_RPC_LOOP_LAG_ERROR_MS: "600000" };

async function hostThatMayNotBeSignalled(label: string) {
	const qa = await supervisedScratch(label);
	await ensureSupervised(qa, { env: NO_STALL_ENV }).then((ensured) => ensured.release());
	const supervisor = await registeredSupervisor(qa);
	const kill = process.kill.bind(process);
	vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
		if (pid === supervisor.pid && signal === "SIGTERM")
			throw Object.assign(new Error("kill() failed: EPERM: Operation not permitted"), { code: "EPERM" });
		return kill(pid, signal);
	});
	return { qa, ...supervisor };
}

const target = (qa: SupervisedScratch) => ({ socket: qa.socket, agentDir: qa.agentDir, force: true });

describe.skipIf(process.platform === "win32")("host stop where the system refuses the signal (senpi#8595)", () => {
	it("asks the host to stop itself, and the record names who asked", async () => {
		const { qa, pid, instanceId } = await hostThatMayNotBeSignalled("denied");

		expect(await stopHost(target(qa))).toEqual({ action: "stopped", pid });
		await expectGoneWithin(pid, 15_000);

		expect(terminalRecords(qa, instanceId)).toEqual([
			expect.objectContaining({
				detection: "engine_stop",
				sender: { kind: "stop", pid: process.pid },
				reason: "operator_stop -> signal:SIGTERM",
			}),
		]);
	});

	it("stops every generation the same way with --all", async () => {
		const { qa, pid, instanceId } = await hostThatMayNotBeSignalled("denied-all");

		expect(await stopAllHosts(target(qa))).toEqual({
			action: "stopped_all",
			stopped: [{ instanceId, pid, current: true }],
			unproven: [],
		});
		await expectGoneWithin(pid, 15_000);
	});

	it("names the refusal and leaves an older host alone, which would drain on the request", async () => {
		const { qa, pid, instanceId } = await hostThatMayNotBeSignalled("denied-older");
		await writeGenerationFile(qa, instanceId, "drain-watch.json", { pid, reportsHeld: true });

		expect(await stopHost(target(qa))).toMatchObject({ action: "refuse", reason: "signal_denied" });
		expect(await stopAllHosts(target(qa))).toMatchObject({ stopped: [], denied: [{ instanceId, pid }] });

		expect(processAlive(pid)).toBe(true);
		for (const file of ["drain-request.json", "stop-intent.json"])
			await expect(stat(join(generationDir(qa, instanceId), file))).rejects.toMatchObject({ code: "ENOENT" });
	});
});
