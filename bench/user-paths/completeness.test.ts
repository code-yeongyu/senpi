import { describe, expect, test } from "bun:test";
import { exitCodeOf, incompleteRows, missingMetrics, REQUIRED_TIMING_METRICS } from "./completeness.ts";
import type { PathReport, SampleRow, Summary } from "./report.ts";

const summary: Summary = { n: 1, min: 1, p50: 1, p95: 1 };
const metricsOf = (names: readonly string[]): Record<string, Summary> =>
	Object.fromEntries(names.map((name) => [name, summary]));
const okSample = (): SampleRow => ({ variant: "v", run: 1, ok: true, actions: 1, metrics: {} });
const failedSample = (): SampleRow => ({ variant: "v", run: 1, ok: false, error: "failed" });
const reportOf = (metrics: Record<string, Summary>, samples: readonly SampleRow[]): PathReport => ({
	id: "bench",
	rank: 1,
	action: "an action",
	variants: { v: { samples: samples.length, failures: samples.filter((row) => !row.ok).length, metrics } },
	samples,
});
const full = (): PathReport => reportOf(metricsOf(REQUIRED_TIMING_METRICS), [okSample()]);

describe("missingMetrics", () => {
	test("names the required metrics a timing row lacks", () => {
		const names = REQUIRED_TIMING_METRICS.filter((name) => name !== "peakRssMb" && name !== "cpuMs");
		expect(missingMetrics(metricsOf(names), "timing")).toEqual(["cpuMs", "peakRssMb"]);
		expect(missingMetrics(metricsOf(REQUIRED_TIMING_METRICS), "timing")).toEqual([]);
	});

	test("asks a counts-mode row only for its counts", () => {
		expect(missingMetrics(metricsOf(["filesOpened", "moduleLoads", "processesSpawned", "bytesRead"]), "counts")).toEqual([
			"bytesWritten",
		]);
	});
});

describe("incompleteRows", () => {
	test("names the path, variant and missing metrics", () => {
		const names = REQUIRED_TIMING_METRICS.filter((name) => name !== "peakRssMb");
		expect(incompleteRows([reportOf(metricsOf(names), [okSample()])], "timing")).toEqual([
			"bench / v: missing peakRssMb",
		]);
		expect(incompleteRows([full()], "timing")).toEqual([]);
	});
});

describe("exitCodeOf", () => {
	test("is 0 for a timing run whose rows carry wall, CPU, peak memory and counts", () => {
		expect(exitCodeOf([full()], "timing")).toBe(0);
	});

	test("is 1 when a row lacks peak memory, CPU, wall time or a count", () => {
		for (const absent of ["peakRssMb", "cpuMs", "wallMs", "readCalls", "processesStarted"]) {
			const names = REQUIRED_TIMING_METRICS.filter((name) => name !== absent);
			expect(exitCodeOf([reportOf(metricsOf(names), [okSample()])], "timing")).toBe(1);
		}
	});

	test("is 1 when a sample failed or a path has no samples", () => {
		expect(exitCodeOf([reportOf(metricsOf(REQUIRED_TIMING_METRICS), [okSample(), failedSample()])], "timing")).toBe(1);
		expect(exitCodeOf([reportOf(metricsOf(REQUIRED_TIMING_METRICS), [])], "timing")).toBe(1);
	});

	test("is 1 for a counts-mode row without its counts", () => {
		expect(
			exitCodeOf([reportOf(metricsOf(["filesOpened", "moduleLoads", "processesSpawned", "bytesRead"]), [okSample()])], "counts"),
		).toBe(1);
	});
});
