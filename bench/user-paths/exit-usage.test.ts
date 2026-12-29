import { describe, expect, test } from "bun:test";
import { CommandHome } from "./command-home.ts";
import { exitUsage } from "./exit-usage.ts";

describe("exitUsage", () => {
	test("converts wait4 microseconds and bytes into milliseconds and MB", () => {
		expect(exitUsage({ cpuTime: { total: 1_234_500n }, maxRSS: 300 * 1024 * 1024 })).toEqual({
			cpuMs: 1234.5,
			peakRssMb: 300,
		});
	});
});

describe("a command the driver starts itself", () => {
	test("CommandHome.run carries CPU and peak memory from wait4 (resourceUsage)", async () => {
		await using home = await CommandHome.open({ target: { omoRoot: process.cwd(), mode: "timing" } });
		const { output, measured } = await home.run(["/bin/sh", "-c", "echo hi"]);
		expect(output).toBe("hi\n");
		expect(measured.metrics.wallMs?.[0]).toBeGreaterThan(0);
		expect(measured.metrics.cpuMs?.[0]).toBeGreaterThan(0);
		expect(measured.metrics.peakRssMb?.[0]).toBeGreaterThan(0);
	});
});
