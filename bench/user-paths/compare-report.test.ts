import { describe, expect, test } from "bun:test";
import {
	comparePath,
	countAgrees,
	failedSamples,
	summarizeCompare,
	timeVerdict,
	type CompareReport,
} from "./compare-report.ts";
import { renderCompareTable } from "./compare-table.ts";
import type { PathDefinition } from "./path.ts";
import { SCHEMA_VERSION, type SampleRow } from "./report.ts";

const demo: PathDefinition = { id: "demo", rank: 1, ranked: "Launch", action: "Do the demo", run: async () => {} };
const host = { class: "8 vCPU, 8 GiB, x86_64, Linux test", cpuCount: 8, memoryGiB: 8, arch: "x86_64", kernel: "test", cpu: "test" };

function sideRows(
	variant: string,
	side: "A" | "B",
	wall: number,
	extra: Readonly<Record<string, readonly number[]>> = {},
): SampleRow[] {
	return Array.from({ length: 10 }, (_, index): SampleRow => ({
		variant,
		run: index + 1,
		side,
		ok: true,
		actions: 1,
		metrics: { wallMs: [wall], cpuMs: [10], peakRssMb: [200], readCalls: [5], readChars: [1000], screenPaints: [1], ...extra },
	}));
}

function toVerdict(report: ReturnType<typeof comparePath>, name: string): string | undefined {
	const comparison = report.variants[name]?.comparisons.wallMs;
	return comparison === undefined ? undefined : timeVerdict(comparison);
}

describe("comparePath", () => {
	test("marks an inside row usable and an outside row unusable with its counted work checked", () => {
		const rowsA = [...sideRows("inside", "A", 100), ...sideRows("slow", "A", 100), ...sideRows("changed", "A", 100)];
		const rowsB = [
			...sideRows("inside", "B", 103),
			...sideRows("slow", "B", 120),
			...sideRows("changed", "B", 120, { readChars: [500] }),
		];
		const report = comparePath(demo, rowsA, rowsB);
		expect(report.variants.inside?.comparisons.wallMs?.usable).toBe(true);
		expect(report.variants.slow?.comparisons.wallMs?.usable).toBe(false);
		expect(report.variants.slow?.comparisons.wallMs?.countsAgree).toBe(true);
		expect(report.variants.changed?.comparisons.wallMs?.countsAgree).toBe(false);
		const differing = report.variants.changed?.comparisons.wallMs?.counts.filter((count) => !count.within);
		expect(differing?.map((count) => count.metric)).toEqual(["readChars"]);
		expect(report.variants.slow?.comparisons.wallMs?.allowedMs).toBe(5);
		expect(report.variants.slow?.comparisons.wallMs?.differenceMs).toBe(20);
		const summary = summarizeCompare([report]);
		expect(summary).toEqual({
			rows: [
				{ row: "demo / inside", usable: true, countsAgree: true, workAgrees: true },
				{ row: "demo / slow", usable: false, countsAgree: true, workAgrees: true },
				{ row: "demo / changed", usable: false, countsAgree: false, workAgrees: false },
			],
			usable: 1,
			unusable: 2,
		});
	});

	test("names the direction of a difference or says it is inside the noise band", () => {
		const report = comparePath(
			demo,
			[...sideRows("inside", "A", 100), ...sideRows("slow", "A", 100), ...sideRows("fast", "A", 120)],
			[...sideRows("inside", "B", 103), ...sideRows("slow", "B", 120), ...sideRows("fast", "B", 100)],
		);
		expect(toVerdict(report, "inside")).toBe("inside the noise band");
		expect(toVerdict(report, "slow")).toBe("slower");
		expect(toVerdict(report, "fast")).toBe("faster");
	});

	test("lists every failed sample with its reason, never an empty one", () => {
		const failed = (error: string): SampleRow => ({ variant: "v", run: 1, side: "B", ok: false, error });
		const report = comparePath(demo, sideRows("v", "A", 100), [...sideRows("v", "B", 100), failed("boom"), failed("")]);
		expect([...failedSamples([report])]).toEqual(["demo / v side B run 1: boom", "demo / v side B run 1: no reason recorded"]);
	});

	test("checks each turn of a variant separately and names the rows by turn", () => {
		const turnRows = (side: "A" | "B", first: number, second: number): SampleRow[] =>
			Array.from({ length: 10 }, (_, index): SampleRow => ({
				variant: "s",
				run: index + 1,
				side,
				ok: true,
				actions: 2,
				metrics: {
					wallMs: [first, second],
					turn1Ms: [first],
					turn2Ms: [second],
					cpuMs: [10],
					peakRssMb: [200],
					readCalls: [5],
					readChars: [1000],
				},
			}));
		const report = comparePath(demo, turnRows("A", 100, 200), turnRows("B", 102, 260));
		const checks = report.variants.s?.comparisons;
		expect(checks?.turn1Ms?.usable).toBe(true);
		expect(checks?.turn2Ms?.usable).toBe(false);
		expect(summarizeCompare([report]).rows.map((row) => row.row)).toEqual(["demo / s, turn 1", "demo / s, turn 2"]);
	});

	test("judges turn 1, turn 4 and the ordinary-turn settle, not the single middle settles", () => {
		const settleRows = (side: "A" | "B", settle1: number, settleOrdinary: number, cpu: number): SampleRow[] =>
			Array.from({ length: 10 }, (_, index): SampleRow => ({
				variant: "s",
				run: index + 1,
				side,
				ok: true,
				actions: 1,
				metrics: {
					wallMs: [100],
					turn1Ms: [100],
					settle1Ms: [settle1],
					settle2Ms: [9999],
					settle4Ms: [700],
					settleOrdinaryMs: [settleOrdinary],
					cpuMs: [cpu],
					peakRssMb: [200],
					readCalls: [5],
					readChars: [1000],
				},
			}));
		const report = comparePath(demo, settleRows("A", 500, 550, 10), settleRows("B", 600, 600, 13));
		const checks = report.variants.s?.comparisons;
		expect(checks?.turn1Ms?.usable).toBe(true);
		expect(checks?.settle1Ms?.usable).toBe(false);
		expect(checks?.settle1Ms?.countsAgree).toBe(true);
		expect(checks?.settle1Ms?.cpu?.within).toBe(false);
		expect(checks?.settle1Ms?.workAgrees).toBe(false);
		expect(checks?.settle2Ms).toBeUndefined();
		expect(checks?.settle4Ms?.usable).toBe(true);
		expect(checks?.settleOrdinaryMs?.usable).toBe(false);
		expect(summarizeCompare([report]).rows.map((row) => row.row)).toEqual([
			"demo / s, turn 1",
			"demo / s, turn 1 settle",
			"demo / s, turn 4 settle",
			"demo / s, settle, ordinary turn",
		]);
	});
});

describe("countAgrees", () => {
	test("accepts one percent of the smaller value with a one unit floor", () => {
		expect(countAgrees(1000, 1009)).toBe(true);
		expect(countAgrees(1000, 1011)).toBe(false);
		expect(countAgrees(0, 1)).toBe(true);
		expect(countAgrees(0, 2)).toBe(false);
	});
});

describe("renderCompareTable", () => {
	test("renders both builds, the noise limit and the counted-work verdict", () => {
		const rowsA = [...sideRows("inside", "A", 100), ...sideRows("slow", "A", 100), ...sideRows("changed", "A", 100)];
		const rowsB = [
			...sideRows("inside", "B", 103),
			...sideRows("slow", "B", 120),
			...sideRows("changed", "B", 120, { readChars: [500] }),
		];
		const paths = [comparePath(demo, rowsA, rowsB)];
		const report: CompareReport = {
			schemaVersion: SCHEMA_VERSION,
			kind: "compare",
			mode: "timing",
			startedAt: "2026-12-25T00:00:00.000Z",
			pairs: 10,
			seed: 1,
			host,
			builds: {
				a: { label: "A", commits: { senpi: "s1", omo: "o1" }, omoEngine: "1.0.0" },
				b: { label: "B", commits: { senpi: "s2", omo: "o2" }, omoEngine: "1.0.0" },
			},
			runtimes: { bun: "1.5.0", node: null },
			load: { before: [0, 0, 0], after: [0, 0, 0] },
			paths,
			summary: summarizeCompare(paths),
		};
		const table = renderCompareTable(report);
		expect(table).toContain("host: 8 vCPU, 8 GiB, x86_64, Linux test. 3 rows.");
		expect(table).toContain("A senpi s1, omo o1 — B senpi s2, omo o2");
		expect(table).toContain("| demo | inside | 10/10 | 100.0 | 100.0 | 100.0 | 103.0 | 103.0 | 103.0 | 3.00 ms (3.0%, limit 5.00 ms) |");
		expect(table).toMatch(/\| demo \| inside \|.*\| inside the noise band \|$/m);
		expect(table).toMatch(/\| demo \| slow \|.*\| slower \|$/m);
		expect(table).toMatch(/\| demo \| changed \|.*\| slower; CPU or counts differ: readChars \|$/m);
		expect(table).toContain("3 rows: 1 inside the noise band (time), 2 outside (faster or slower).");
		expect(table).toContain("- demo / slow: CPU and counts agree");
		expect(table).toContain("- demo / changed: CPU or counts differ");
	});

	test("renders the ordinary-turn settle row and leaves out the single middle settles", () => {
		const settleRows = (side: "A" | "B", value: number): SampleRow[] =>
			Array.from({ length: 10 }, (_, index): SampleRow => ({
				variant: "s",
				run: index + 1,
				side,
				ok: true,
				actions: 1,
				metrics: {
					wallMs: [100],
					turn1Ms: [100],
					settle1Ms: [value],
					settle2Ms: [value],
					settle4Ms: [value],
					settleOrdinaryMs: [value],
					cpuMs: [10],
					peakRssMb: [200],
					readCalls: [5],
					readChars: [1000],
				},
			}));
		const paths = [comparePath(demo, settleRows("A", 500), settleRows("B", 520))];
		const report: CompareReport = {
			schemaVersion: SCHEMA_VERSION,
			kind: "compare",
			mode: "timing",
			startedAt: "2026-12-25T00:00:00.000Z",
			pairs: 10,
			seed: 1,
			host,
			builds: {
				a: { label: "A", commits: { senpi: "s1", omo: "o1" }, omoEngine: "1.0.0" },
				b: { label: "B", commits: { senpi: "s2", omo: "o2" }, omoEngine: "1.0.0" },
			},
			runtimes: { bun: "1.5.0", node: null },
			load: { before: [0, 0, 0], after: [0, 0, 0] },
			paths,
			summary: summarizeCompare(paths),
		};
		const table = renderCompareTable(report);
		expect(table).toContain("| demo | s, settle, ordinary turn |");
		expect(table).toContain("| demo | s, turn 1 settle |");
		expect(table).toContain("| demo | s, turn 4 settle |");
		expect(table).not.toContain("turn 2 settle");
	});
});
