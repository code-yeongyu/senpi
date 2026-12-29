import type { PathReport, Summary } from "./report.ts";
import type { Mode } from "./terminal.ts";

/** What every timing row must carry: wall time, CPU, peak memory and the counted work of the action. */
export const REQUIRED_TIMING_METRICS = [
	"wallMs",
	"cpuMs",
	"peakRssMb",
	"readCalls",
	"writeCalls",
	"readChars",
	"writeChars",
	"storageReadBytes",
	"storageWriteBytes",
	"voluntarySwitches",
	"involuntarySwitches",
	"processesStarted",
] as const;

/** What every counts-mode row must carry; this mode has no times or memory. */
export const REQUIRED_COUNT_METRICS = [
	"filesOpened",
	"moduleLoads",
	"processesSpawned",
	"bytesRead",
	"bytesWritten",
] as const;

/** The required metrics of one variant that are absent. */
export function missingMetrics(metrics: Readonly<Record<string, Summary>>, mode: Mode): readonly string[] {
	const required = mode === "timing" ? REQUIRED_TIMING_METRICS : REQUIRED_COUNT_METRICS;
	return required.filter((name) => metrics[name] === undefined);
}

/** One line per variant that lacks a required metric: path / variant: missing a, b. */
export function incompleteRows(reports: readonly PathReport[], mode: Mode): readonly string[] {
	const lines: string[] = [];
	for (const report of reports) {
		for (const [variant, own] of Object.entries(report.variants)) {
			const missing = missingMetrics(own.metrics, mode);
			if (missing.length > 0) lines.push(`${report.id} / ${variant}: missing ${missing.join(", ")}`);
		}
	}
	return lines;
}

/** Exit code of a run: 1 when a sample failed or a row lacks wall, CPU, peak memory or counts; else 0. */
export function exitCodeOf(reports: readonly PathReport[], mode: Mode): number {
	const failed = reports.some(({ samples }) => samples.length === 0 || samples.some((row) => !row.ok));
	return failed || incompleteRows(reports, mode).length > 0 ? 1 : 0;
}
