import { percentile } from "../../packages/ai/bench/_meta.ts";
import type { Measurement, PathDefinition } from "./path.ts";
import type { Mode } from "./terminal.ts";

export const SCHEMA_VERSION = 1;

export type SampleRow =
	| ({ readonly variant: string; readonly run: number; readonly ok: true } & Measurement)
	| { readonly variant: string; readonly run: number; readonly ok: false; readonly error: string };

/** Percentiles are nearest-rank, so with fewer than 20 values p95 is the largest one. */
export interface Summary {
	readonly n: number;
	readonly min: number;
	readonly p50: number;
	readonly p95: number;
}

export interface VariantReport {
	readonly samples: number;
	readonly failures: number;
	readonly metrics: Readonly<Record<string, Summary>>;
}

export interface PathReport extends Pick<PathDefinition, "id" | "rank" | "action"> {
	readonly variants: Readonly<Record<string, VariantReport>>;
	readonly samples: readonly SampleRow[];
}

export interface Report {
	readonly schemaVersion: typeof SCHEMA_VERSION;
	readonly mode: Mode;
	readonly startedAt: string;
	readonly runs: number;
	readonly commits: { readonly senpi: string | null; readonly omo: string | null };
	/** The senpi release this omo runs. It is the installed package, not the senpi checkout of the driver. */
	readonly omoEngine: string | null;
	readonly runtimes: { readonly bun: string; readonly node: string | null };
	readonly machine: { readonly cpuCount: number; readonly cpu: string | null; readonly kernel: string };
	readonly load: { readonly before: readonly number[]; readonly after: readonly number[] };
	readonly paths: readonly PathReport[];
}

function summarizeVariant(rows: readonly SampleRow[]): VariantReport {
	const values = new Map<string, number[]>();
	for (const row of rows) {
		if (!row.ok) continue;
		for (const [metric, measured] of Object.entries(row.metrics)) {
			values.set(metric, [...(values.get(metric) ?? []), ...measured]);
		}
	}
	const metrics = [...values].map(([metric, all]): [string, Summary] => [
		metric,
		{ n: all.length, min: Math.min(...all), p50: percentile(all, 50), p95: percentile(all, 95) },
	]);
	return {
		samples: rows.length,
		failures: rows.filter((row) => !row.ok).length,
		metrics: Object.fromEntries(metrics),
	};
}

export function reportPath(path: PathDefinition, samples: readonly SampleRow[]): PathReport {
	const variants = [...new Set(samples.map((row) => row.variant))].map((variant): [string, VariantReport] => [
		variant,
		summarizeVariant(samples.filter((row) => row.variant === variant)),
	]);
	return { id: path.id, rank: path.rank, action: path.action, variants: Object.fromEntries(variants), samples };
}

const round = (value: number): string => String(Math.round(value * 100) / 100);

/** The report as lines for a person at a terminal. */
export function* describe(report: PathReport): Generator<string> {
	for (const [variant, { samples, failures, metrics }] of Object.entries(report.variants)) {
		yield `${report.id} / ${variant}: ${samples} samples, ${failures} failed`;
		for (const [metric, { n, min, p50, p95 }] of Object.entries(metrics)) {
			yield `  ${metric.padEnd(16)} n=${n} min=${round(min)} p50=${round(p50)} p95=${round(p95)}`;
		}
	}
	for (const row of report.samples) if (!row.ok) yield `  FAILED ${row.variant} run ${row.run}: ${row.error}`;
}
