import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestLog } from "./request-log.ts";
import { OmoTerminal } from "./terminal.ts";

describe("a process that exits during the action", () => {
	test("OmoTerminal.measure reports its CPU and peak memory from wait4 (resourceUsage)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "exit-usage-"));
		try {
			const requests = new RequestLog({ port: 0, requests: [] });
			await using omo = new OmoTerminal({
				command: ["/bin/sh", "-c", "read line; exit 0"],
				cwd: dir,
				env: { PATH: process.env.PATH ?? "", HOME: dir, TERM: "xterm-256color" },
				home: dir,
				requests,
				mode: "timing",
				traceDir: join(dir, "trace"),
				deadline: performance.now() + 20_000,
			});
			const from = omo.mark();
			omo.type("\n");
			await omo.quit();
			const measured = omo.measure(from, [1]);
			expect(measured.metrics.cpuMs?.[0]).toBeGreaterThan(0);
			expect(measured.metrics.peakRssMb?.[0]).toBeGreaterThan(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
