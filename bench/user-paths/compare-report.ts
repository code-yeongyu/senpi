import type { Host } from "./host.ts";
import type { Side } from "./pairing.ts";
import type { PathDefinition } from "./path.ts";
import { checkLimit } from "./repeatability.ts";
import { type PathReport, reportPath, type SampleRow, SCHEMA_VERSION, type Summary, type VariantReport } from "./report.ts";
import type { Mode } from "./terminal.ts";
import { ORDINARY_SETTLE_METRIC, timedMetrics } from "./turn-rows.ts";

/** Counted work agrees when the two sides differ by at most one percent of the smaller value or one unit. */
export const COUNT_SHARE = 0.01;
export const COUNT_FLOOR = 1;
export const COUNT_METRICS = [
	"readCalls",
	"writeCalls",
	"readChars",
	"writeChars",
	"storageReadBytes",
	"storageWriteBytes",
	"processesStarted",
	"terminalBytes",
	"screenPaints",
	"modelRequestBytes",
	"modelContextMessages",
	"modelContextChars",
	"modelSideRequests",
] as const;

export interface CountComparison {
	readonly metric: string;
	readonly a: number;
	readonly b: number;
	readonly difference: number;
	readonly allowed: number;
	readonly within: boolean;
}

/** CPU time of the two sides, judged with the same noise limit as a row's time. */
export interface CpuComparison {
	readonly a: number;
	readonly b: number;
	readonly differenceMs: number;
	readonly allowedMs: number;
	readonly share: number;
	readonly within: boolean;
}

/** One timed row's A/A check against the fixed noise limit, with the counted work beside it. */
export interface Comparison {
	readonly metric: string;
	readonly a: Summary;
	readonly b: Summary;
	readonly differenceMs: number;
	readonly allowedMs: number;
	readonly share: number;
	readonly inside: boolean;
	/** A row's time can be compared only inside the limit; an unusable row is reported by its counted work. */
	readonly usable: boolean;
	readonly counts: readonly CountComparison[];
	readonly countsAgree: boolean;
	readonly cpu: CpuComparison | undefined;
	/** True when the time is usable, or when it is not and the CPU and the counted work agree. */
	readonly workAgrees: boolean;
}

export function countAgrees(a: number, b: number): boolean {
	return Math.abs(a - b) <= Math.max(Math.min(a, b) * COUNT_SHARE, COUNT_FLOOR);
}

export function countComparisons(variant: VariantReport): readonly CountComparison[] {
	const out: CountComparison[] = [];
	for (const metric of COUNT_METRICS) {
		const a = variant.sides?.A?.metrics[metric]?.p50;
		const b = variant.sides?.B?.metrics[metric]?.p50;
		if (a === undefined || b === undefined) continue;
		out.push({
			metric,
			a,
			b,
			difference: Math.abs(a - b),
			allowed: Math.max(Math.min(a, b) * COUNT_SHARE, COUNT_FLOOR),
			within: countAgrees(a, b),
		});
	}
	return out;
}

export function comparisonsOf(variant: VariantReport): Readonly<Record<string, Comparison>> {
	const counts = countComparisons(variant);
	const countsAgree = counts.every((count) => count.within);
	const cpuA = variant.sides?.A?.metrics.cpuMs?.p50;
	const cpuB = variant.sides?.B?.metrics.cpuMs?.p50;
	let cpu: CpuComparison | undefined;
	if (cpuA !== undefined && cpuB !== undefined) {
		const cpuCheck = checkLimit(cpuA, cpuB);
		cpu = {
			a: cpuA,
			b: cpuB,
			differenceMs: cpuCheck.differenceMs,
			allowedMs: cpuCheck.allowedMs,
			share: cpuCheck.share,
			within: cpuCheck.inside,
		};
	}
	const workAgrees = countsAgree && (cpu === undefined || cpu.within);
	const out: Record<string, Comparison> = {};
	for (const metric of timedMetrics(variant.metrics)) {
		const a = variant.sides?.A?.metrics[metric];
		const b = variant.sides?.B?.metrics[metric];
		if (a === undefined || b === undefined) continue;
		const check = checkLimit(a.p50, b.p50);
		out[metric] = {
			metric,
			a,
			b,
			differenceMs: check.differenceMs,
			allowedMs: check.allowedMs,
			share: check.share,
			inside: check.inside,
			usable: check.inside,
			counts,
			countsAgree,
			cpu,
			workAgrees,
		};
	}
	return out;
}

export interface CompareVariant extends VariantReport {
	readonly comparisons: Readonly<Record<string, Comparison>>;
}

export interface ComparePath extends Omit<PathReport, "variants"> {
	readonly variants: Readonly<Record<string, CompareVariant>>;
}

export interface BuildInfo {
	readonly label: Side;
	readonly commits: { readonly senpi: string | null; readonly omo: string | null };
	readonly omoEngine: string;
}

export interface CompareRowVerdict {
	readonly row: string;
	readonly usable: boolean;
	readonly countsAgree: boolean;
	readonly workAgrees: boolean;
}

export interface CompareSummary {
	readonly rows: readonly CompareRowVerdict[];
	readonly usable: number;
	readonly unusable: number;
}

export interface CompareReport {
	readonly schemaVersion: typeof SCHEMA_VERSION;
	readonly kind: "compare";
	readonly mode: Mode;
	readonly startedAt: string;
	readonly pairs: number;
	readonly seed: number;
	/** Host class and size, never a machine name. */
	readonly host: Host;
	readonly builds: { readonly a: BuildInfo; readonly b: BuildInfo };
	readonly runtimes: { readonly bun: string; readonly node: string | null };
	readonly load: { readonly before: readonly number[]; readonly after: readonly number[] };
	readonly paths: readonly ComparePath[];
	readonly summary: CompareSummary;
}

export function comparePath(path: PathDefinition, rowsA: readonly SampleRow[], rowsB: readonly SampleRow[]): ComparePath {
	const report = reportPath(path, [...rowsA, ...rowsB]);
	const variants: Record<string, CompareVariant> = {};
	for (const [name, variant] of Object.entries(report.variants)) {
		variants[name] = { ...variant, comparisons: comparisonsOf(variant) };
	}
	return { id: report.id, rank: report.rank, action: report.action, variants, samples: report.samples };
}

/** Whether side B is slower than side A beyond the noise limit, faster, or inside it. */
export function timeVerdict(comparison: Comparison): "faster" | "slower" | "inside the noise band" {
	if (comparison.differenceMs <= comparison.allowedMs) return "inside the noise band";
	return comparison.b.p50 > comparison.a.p50 ? "slower" : "faster";
}

export function rowLabel(pathId: string, variant: string, metric: string): string {
	if (metric === ORDINARY_SETTLE_METRIC) return `${pathId} / ${variant}, settle, ordinary turn`;
	const settle = /^settle(\d+)Ms$/.exec(metric);
	if (settle !== null) return `${pathId} / ${variant}, turn ${settle[1]} settle`;
	const match = /^turn(\d+)Ms$/.exec(metric);
	return match === null ? `${pathId} / ${variant}` : `${pathId} / ${variant}, turn ${match[1]}`;
}

export function summarizeCompare(paths: readonly ComparePath[]): CompareSummary {
	const rows: CompareRowVerdict[] = [];
	for (const path of paths) {
		for (const [variant, own] of Object.entries(path.variants)) {
			for (const comparison of Object.values(own.comparisons)) {
				rows.push({
					row: rowLabel(path.id, variant, comparison.metric),
					usable: comparison.usable,
					countsAgree: comparison.countsAgree,
					workAgrees: comparison.workAgrees,
				});
			}
		}
	}
	const usable = rows.filter((row) => row.usable).length;
	return { rows, usable, unusable: rows.length - usable };
}

/** Every failed sample with its reason, so a run never ends without saying which row failed and why. */
export function* failedSamples(paths: readonly ComparePath[]): Generator<string> {
	for (const path of paths) {
		for (const row of path.samples) {
			if (row.ok) continue;
			const reason = row.error.trim() === "" ? "no reason recorded" : row.error;
			yield `${rowLabel(path.id, row.variant, "wallMs")}${row.side === undefined ? "" : ` side ${row.side}`} run ${row.run}: ${reason}`;
		}
	}
}
