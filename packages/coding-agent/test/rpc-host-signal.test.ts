import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { signalProven } from "../src/modes/rpc/host-signal-proof.ts";

const proven = async () => true;

/**
 * The race an ownership proof cannot close: a generation may exit between the moment its identity
 * is proven and the moment the signal is sent. A drained host reaches its empty-exit within
 * milliseconds of being asked to drain, so this is ordinary on a loaded machine - and every caller
 * of this helper is asking the host to LEAVE, which a host that already left has done.
 */
describe("signalProven", () => {
	it("reports delivery and ends the process when the generation is alive", async () => {
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		const exited = once(child, "exit");

		expect(await signalProven(child.pid ?? 0, "SIGTERM", proven)).toBe("sent");

		const [code, signal] = await exited;
		expect({ code, signal }).toEqual({ code: null, signal: "SIGTERM" });
	}, 20_000);

	it("reports a generation that was already gone instead of throwing ESRCH", async () => {
		const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
		await once(child, "exit");

		expect(await signalProven(child.pid ?? 0, "SIGKILL", proven)).toBe("gone");
	}, 20_000);

	it("reports a generation that left while it was being proven", async () => {
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		await once(child, "spawn");

		const outcome = await signalProven(child.pid ?? 0, "SIGTERM", async () => {
			child.kill("SIGKILL");
			await once(child, "exit");
			return true;
		});

		expect(outcome).toBe("gone");
	});

	it("sends nothing to a process that is not proven", async () => {
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		await once(child, "spawn");
		const kill = vi.spyOn(process, "kill");
		try {
			expect(await signalProven(child.pid ?? 0, "SIGTERM", async () => false)).toBe("unproven");
			expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
		} finally {
			kill.mockRestore();
			child.kill("SIGKILL");
		}
	});
});
