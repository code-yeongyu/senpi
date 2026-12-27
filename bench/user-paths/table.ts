// Renders the baseline table from the JSON files of the runs, one per path:
// bun bench/user-paths/table.ts [--out <table.md>] <run.json>...
import { parseArgs } from "node:util";
import { BenchError, errorText } from "./errors.ts";
import { property } from "./json.ts";
import { checkLimit } from "./repeatability.ts";
import type { Summary } from "./report.ts";
import { settleMetrics, turnMetrics } from "./turn-rows.ts";

export interface TableSummary {
	readonly samples: number;
	readonly failures: number;
	readonly metrics: Readonly<Record<string, Summary>>;
}

export interface TableVariant extends TableSummary {
	readonly sides: Readonly<Record<string, TableSummary>>;
}

export interface TablePath {
	readonly id: string;
	readonly rank: number;
	readonly variants: Readonly<Record<string, TableVariant>>;
}

/** The count metrics in the order the table lists them, with their short names and whether they are bytes. */
export const COUNT_COLUMNS = [
	["readCalls", "syscr", false],
	["writeCalls", "syscw", false],
	["readChars", "rchar", true],
	["writeChars", "wchar", true],
	["storageReadBytes", "read_bytes", true],
	["storageWriteBytes", "write_bytes", true],
	["voluntarySwitches", "vcsw", false],
	["involuntarySwitches", "ivcsw", false],
	["processesStarted", "procs", false],
	["terminalBytes", "tty", true],
	["screenPaints", "paints", false],
] as const;

const numberAt = (value: unknown, name: string, where: string): number => {
	const found = property(value, name);
	if (typeof found !== "number") throw new BenchError(`${where}: ${name} is not a number`);
	return found;
};

const stringAt = (value: unknown, name: string, where: string): string => {
	const found = property(value, name);
	if (typeof found !== "string") throw new BenchError(`${where}: ${name} is not a string`);
	return found;
};

const entriesOf = (value: unknown, where: string): readonly (readonly [string, unknown])[] => {
	if (typeof value !== "object" || value === null) throw new BenchError(`${where} is not an object`);
	return Object.keys(value).map((key): [string, unknown] => [key, Reflect.get(value, key)]);
};

const listAt = (value: unknown, name: string, where: string): readonly unknown[] => {
	const found = property(value, name);
	if (!Array.isArray(found)) throw new BenchError(`${where}: ${name} is not a list`);
	const items: readonly unknown[] = found;
	return items;
};

function summariesOf(value: unknown, where: string): Readonly<Record<string, Summary>> {
	const out: Record<string, Summary> = {};
	for (const [name, item] of entriesOf(value, where)) {
		const at = `${where}.${name}`;
		out[name] = {
			n: numberAt(item, "n", at),
			min: numberAt(item, "min", at),
			p50: numberAt(item, "p50", at),
			p95: numberAt(item, "p95", at),
		};
	}
	return out;
}

function summaryOf(value: unknown, where: string): TableSummary {
	return {
		samples: numberAt(value, "samples", where),
		failures: numberAt(value, "failures", where),
		metrics: summariesOf(property(value, "metrics"), where),
	};
}

function readVariant(value: unknown, where: string): TableVariant {
	const sides: Record<string, TableSummary> = {};
	const foundSides = property(value, "sides");
	if (foundSides !== undefined) {
		for (const [side, own] of entriesOf(foundSides, `${where}.sides`)) {
			sides[side] = summaryOf(own, `${where}.sides.${side}`);
		}
	}
	return { ...summaryOf(value, where), sides };
}

function readPath(value: unknown, where: string): TablePath {
	const variants: Record<string, TableVariant> = {};
	for (const [variant, own] of entriesOf(property(value, "variants"), `${where}.variants`)) {
		variants[variant] = readVariant(own, `${where}.variants.${variant}`);
	}
	return { id: stringAt(value, "id", where), rank: numberAt(value, "rank", where), variants };
}

/** Reads the paths of one run's JSON report. */
export function parseRun(text: string, file: string): readonly TablePath[] {
	const parsed: unknown = JSON.parse(text);
	return listAt(parsed, "paths", file).map((path, index) => readPath(path, `${file}#paths[${index}]`));
}

export const fixed = (value: number, digits: number): string => {
	if (!Number.isFinite(value)) return "∞";
	return value.toFixed(digits);
};

export const ms = (value: number): string => fixed(value, value < 10 ? 2 : 1);

export const bytes = (value: number): string => {
	if (value < 1024) return `${fixed(value, value < 100 ? 1 : 0)} B`;
	if (value < 1024 ** 2) return `${fixed(value / 1024, 1)} KB`;
	if (value < 1024 ** 3) return `${fixed(value / 1024 ** 2, 1)} MB`;
	return `${fixed(value / 1024 ** 3, 2)} GB`;
};

export const countValue = (value: number, isBytes: boolean): string => {
	if (isBytes) return bytes(value);
	if (value < 10) return fixed(value, 2);
	if (value < 100) return fixed(value, 1);
	return String(Math.round(value));
};

export function countsCell(metrics: Readonly<Record<string, Summary>>): string {
	const parts: string[] = [];
	for (const [metric, name, isBytes] of COUNT_COLUMNS) {
		const summary = metrics[metric];
		if (summary !== undefined) parts.push(`${name} ${countValue(summary.p50, isBytes)}`);
	}
	return parts.length === 0 ? "-" : parts.join(" · ");
}

interface Row {
	readonly rank: number;
	readonly cells: readonly string[];
}

function rowFor(
	path: TablePath,
	label: string,
	metric: string,
	own: TableVariant,
	wall: Summary | undefined,
): Row {
	const cpu = own.metrics.cpuMs;
	const memory = own.metrics.peakRssMb;
	const sideA = own.sides.A;
	const sideB = own.sides.B;
	const n = sideA !== undefined && sideB !== undefined ? `${sideA.samples}/${sideB.samples}` : String(own.samples);
	let aOverA = "-";
	let limit = "-";
	const aMetric = sideA?.metrics[metric];
	const bMetric = sideB?.metrics[metric];
	if (aMetric !== undefined && bMetric !== undefined) {
		const check = checkLimit(aMetric.p50, bMetric.p50);
		const share = Number.isFinite(check.share) ? `${fixed(check.share * 100, 1)}%` : "∞";
		aOverA = `${ms(check.differenceMs)} ms (${share}, limit ${ms(check.allowedMs)} ms)`;
		limit = check.inside ? "inside" : "unusable";
	}
	return {
		rank: path.rank,
		cells: [
			path.id,
			label,
			n,
			wall === undefined ? "-" : ms(wall.min),
			wall === undefined ? "-" : ms(wall.p50),
			wall === undefined ? "-" : ms(wall.p95),
			cpu === undefined ? "-" : ms(cpu.p50),
			memory === undefined ? "-" : fixed(memory.p50, 1),
			countsCell(own.metrics),
			aOverA,
			limit,
		],
	};
}

/** One row per turn when a variant carries turn1Ms..turnNMs (and one settle row per turn), else one row for its wallMs. */
function rowsOf(path: TablePath, variant: string, own: TableVariant): readonly Row[] {
	const turns = turnMetrics(own.metrics);
	if (turns.length > 0) {
		const settles = settleMetrics(own.metrics);
		const rows: Row[] = [];
		for (const turn of turns) {
			rows.push(rowFor(path, `${variant}, turn ${turn.turn}`, turn.metric, own, turn.summary));
			const settle = settles.find((candidate) => candidate.turn === turn.turn);
			if (settle !== undefined) {
				rows.push(rowFor(path, `${variant}, turn ${turn.turn} settle`, settle.metric, own, settle.summary));
			}
		}
		return rows;
	}
	return [rowFor(path, variant, "wallMs", own, own.metrics.wallMs)];
}

const HEADER = [
	"path",
	"variant",
	"n A/B",
	"min ms",
	"p50 ms",
	"p95 ms",
	"CPU ms",
	"memory MB",
	"counts (median per action)",
	"A/A difference",
	"limit",
] as const;

/** The table as Markdown, one row per path and variant, paths in rank order. */
export function renderTable(runs: readonly (readonly TablePath[])[]): string {
	const rows = runs
		.flatMap((run) =>
			run.flatMap((path) => Object.entries(path.variants).flatMap(([variant, own]) => rowsOf(path, variant, own))),
		)
		.sort((a, b) => a.rank - b.rank);
	const lines = [
		"# Baseline of the omo user paths",
		"",
		"Wall times and CPU are milliseconds per action; memory is the peak RSS of the sample's process tree in MB.",
		"`n A/B` is the number of counted samples on each side of the interleaved run (same build on both sides, seed run left out).",
		"`counts` are medians per action over both sides: /proc syscr, syscw, rchar, wchar, read_bytes, write_bytes,",
		"context switches (vcsw, ivcsw), processes started, terminal bytes written and screen paints.",
		"`A/A difference` is |p50(A) − p50(B)| of the row's time; the limit is the larger of 5% of the smaller median and 2 ms.",
		"A row outside the limit is `unusable` for timing and is reported by its CPU and counted work instead.",
		"",
		`| ${HEADER.join(" | ")} |`,
		`| ${HEADER.map(() => "---").join(" | ")} |`,
		...rows.map((row) => `| ${row.cells.join(" | ")} |`),
	];
	const outside = rows.filter((row) => row.cells.at(-1) === "unusable");
	lines.push(
		"",
		`${rows.length} rows, ${rows.filter((row) => row.cells.at(-1) === "inside").length} inside the limit, ${outside.length} unusable.`,
	);
	if (outside.length > 0) {
		lines.push(`Unusable (reported by counted work): ${outside.map((row) => `${row.cells[0]} / ${row.cells[1]}`).join(", ")}`);
	}
	const enterRows = rows.filter((row) => row.cells[0] === "enter");
	if (enterRows.some((row) => (row.cells[1] ?? "").includes("second prompt, reflection off"))) {
		lines.push(
			"",
			"## enter notes",
			"- `enter / empty, second prompt, reflection off` and `enter / 2000-messages, second prompt, reflection off` measure the next prompt after one answered warm-up prompt, with `memory.reflection.enabled=false` in the sample's `.omo/omo.json`. They are not comparable with the first-prompt rows.",
			"- `enter / empty, first prompt` and `enter / 2000-messages, first prompt` use the default configuration: memory reflection as shipped, no warm-up, no `.omo/omo.json`.",
		);
	}
	return `${lines.join("\n")}\n`;
}

async function main(): Promise<number> {
	const { values, positionals } = parseArgs({
		args: process.argv.slice(2),
		allowPositionals: true,
		options: { out: { type: "string" } },
	});
	if (positionals.length === 0) {
		throw new BenchError("usage: bun bench/user-paths/table.ts [--out <table.md>] <run.json>...");
	}
	const runs: (readonly TablePath[])[] = [];
	for (const file of positionals) runs.push(parseRun(await Bun.file(file).text(), file));
	const table = renderTable(runs);
	if (values.out !== undefined) await Bun.write(values.out, table);
	process.stdout.write(table);
	return 0;
}

if (import.meta.main) {
	try {
		process.exitCode = await main();
	} catch (error) {
		console.error(errorText(error));
		process.exitCode = 2;
	}
}
