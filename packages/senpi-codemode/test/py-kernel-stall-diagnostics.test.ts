import { expect, it } from "vitest";
import { collectDiagnostics, type ProbeResult } from "./py-kernel/stall-diagnostics.ts";

// senpi#8953: a slow probe must not delay the start of any other observation.
it("starts all Windows stall probes together and keeps each result with its interpreter", async () => {
	const release = Promise.withResolvers<void>();
	const pids = [2 ** 22 + 1, 2 ** 22 + 2];
	const sampling: number[] = [];
	const commands: string[] = [];
	const report = collectDiagnostics(
		pids,
		true,
		async (command, args): Promise<ProbeResult> => {
			const line = [command, ...args].join(" ");
			commands.push(line);
			await release.promise;
			return { command: line, available: true, exitCode: 0, output: line };
		},
		async (pid) => {
			sampling.push(pid);
			await release.promise;
			return [String(pid)];
		},
	);

	try {
		expect(sampling).toEqual(pids);
		expect(commands).toHaveLength(5);
	} finally {
		release.resolve();
	}
	const { interpreters, defender } = await report;
	expect(defender?.output).toContain("Get-MpComputerStatus");
	expect(interpreters).toHaveLength(pids.length);
	for (const [index, pid] of pids.entries()) {
		expect(interpreters[index]).toMatchObject({
			pid,
			cpu: [String(pid)],
			threads: { output: expect.stringContaining(`Get-Process -Id ${pid}`) },
			pyspy: { output: `py-spy dump --native --pid ${pid}` },
		});
	}
});
