import type { ComparePath, CompareReport, CompareVariant, Comparison } from "./compare-report.ts";
import { timeVerdict } from "./compare-report.ts";
import type { Summary } from "./report.ts";
import { COUNT_COLUMNS, countValue, fixed, ms } from "./table.ts";
import { settleMetrics, turnMetrics } from "./turn-rows.ts";

const HEADER = [
	"path",
	"variant",
	"n A/B",
	"A min ms",
	"A p50 ms",
	"A p95 ms",
	"B min ms",
	"B p50 ms",
	"B p95 ms",
	"A/A difference",
	"A CPU / B CPU ms",
	"A mem / B mem MB",
	"counts A / B (median per action)",
	"verdict",
] as const;

interface Line {
	readonly rank: number;
	readonly cells: readonly string[];
}

function metricCell(metrics: Readonly<Record<string, Summary>>, name: string, format: (value: number) => string): string {
	const summary = metrics[name];
	return summary === undefined ? "-" : format(summary.p50);
}

function countPair(comparison: Comparison): string {
	const parts: string[] = [];
	for (const [metric, name, isBytes] of COUNT_COLUMNS) {
		const found = comparison.counts.find((count) => count.metric === metric);
		if (found !== undefined) parts.push(`${name} ${countValue(found.a, isBytes)}/${countValue(found.b, isBytes)}`);
	}
	const extra = comparison.counts.filter(
		(count) => !COUNT_COLUMNS.some(([metric]) => metric === count.metric),
	);
	for (const count of extra) parts.push(`${count.metric} ${countValue(count.a, false)}/${countValue(count.b, false)}`);
	return parts.length === 0 ? "-" : parts.join(" · ");
}

function verdictOf(comparison: Comparison): string {
	const verdict = timeVerdict(comparison);
	const differing: string[] = [];
	for (const count of comparison.counts) if (!count.within) differing.push(count.metric);
	if (comparison.cpu !== undefined && !comparison.cpu.within) differing.push("cpuMs");
	if (differing.length === 0) return verdict;
	return `${verdict}; CPU or counts differ: ${differing.join(", ")}`;
}

function lineFor(
	path: ComparePath,
	label: string,
	own: CompareVariant,
	comparison: Comparison,
): Line {
	const sideA = own.sides?.A;
	const sideB = own.sides?.B;
	const nA = sideA?.metrics[comparison.metric]?.n ?? sideA?.samples ?? 0;
	const nB = sideB?.metrics[comparison.metric]?.n ?? sideB?.samples ?? 0;
	const share = Number.isFinite(comparison.share) ? `${fixed(comparison.share * 100, 1)}%` : "∞";
	const cpuA = sideA === undefined ? "-" : metricCell(sideA.metrics, "cpuMs", ms);
	const cpuB = sideB === undefined ? "-" : metricCell(sideB.metrics, "cpuMs", ms);
	const memA = sideA === undefined ? "-" : metricCell(sideA.metrics, "peakRssMb", (value) => fixed(value, 1));
	const memB = sideB === undefined ? "-" : metricCell(sideB.metrics, "peakRssMb", (value) => fixed(value, 1));
	return {
		rank: path.rank,
		cells: [
			path.id,
			label,
			`${nA}/${nB}`,
			ms(comparison.a.min),
			ms(comparison.a.p50),
			ms(comparison.a.p95),
			ms(comparison.b.min),
			ms(comparison.b.p50),
			ms(comparison.b.p95),
			`${ms(comparison.differenceMs)} ms (${share}, limit ${ms(comparison.allowedMs)} ms)`,
			`${cpuA} / ${cpuB}`,
			`${memA} / ${memB}`,
			countPair(comparison),
			verdictOf(comparison),
		],
	};
}

function linesOf(path: ComparePath, variant: string, own: CompareVariant): readonly Line[] {
	const turns = turnMetrics(own.metrics);
	if (turns.length > 0) {
		const settles = settleMetrics(own.metrics);
		const lines: Line[] = [];
		for (const turn of turns) {
			const comparison = own.comparisons[turn.metric];
			if (comparison !== undefined) lines.push(lineFor(path, `${variant}, turn ${turn.turn}`, own, comparison));
			const settle = settles.find((candidate) => candidate.turn === turn.turn);
			const settleComparison = settle === undefined ? undefined : own.comparisons[settle.metric];
			if (settle !== undefined && settleComparison !== undefined) {
				lines.push(lineFor(path, `${variant}, turn ${turn.turn} settle`, own, settleComparison));
			}
		}
		return lines;
	}
	const comparison = own.comparisons.wallMs;
	return comparison === undefined ? [] : [lineFor(path, variant, own, comparison)];
}

/** The compare report as a Markdown table: side A against side B per row with the fixed noise limit and the counts. */
export function renderCompareTable(report: CompareReport): string {
	const lines = report.paths
		.flatMap((path) => Object.entries(path.variants).flatMap(([variant, own]) => linesOf(path, variant, own)))
		.sort((a, b) => a.rank - b.rank);
	const build = (name: "a" | "b"): string => {
		const info = report.builds[name];
		return `${info.label} senpi ${info.commits.senpi ?? "unknown"}, omo ${info.commits.omo ?? "unknown"}`;
	};
	const outside = report.summary.rows.filter((row) => !row.usable);
	const text = [
		"# Compare two builds in alternating pairs",
		"",
		`host: ${report.host.class}. ${report.summary.rows.length} rows.`,
		`Pairs: ${report.pairs} (order AB, BA, ...), seed runs: ${report.seed}. Times are ms per action, memory is peak RSS in MB.`,
		`The difference is the difference of the two medians; the limit is the larger of 5% of the smaller median and 2 ms.`,
		"A row is faster or slower when its difference is above the limit, inside the noise band otherwise. Every row is also checked by its CPU and counted work (reads, bytes, model context, paints, processes) with the same limit.",
		"",
		`${build("a")} — ${build("b")}`,
		"",
		`| ${HEADER.join(" | ")} |`,
		`| ${HEADER.map(() => "---").join(" | ")} |`,
		...lines.map((line) => `| ${line.cells.join(" | ")} |`),
		"",
		`${lines.length} rows: ${report.summary.usable} inside the noise band (time), ${report.summary.unusable} outside (faster or slower).`,
	];
	if (outside.length > 0) {
		text.push(
			"",
			"## Rows outside the noise band (judged also by CPU and counted work)",
			...outside.map((row) => `- ${row.row}: ${row.workAgrees ? "CPU and counts agree" : "CPU or counts differ"}`),
		);
	}
	return `${text.join("\n")}\n`;
}
