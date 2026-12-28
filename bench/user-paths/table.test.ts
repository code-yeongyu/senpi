import { describe, expect, test } from "bun:test";
import type { PathDefinition } from "./path.ts";
import { reportPath, type Report, type SampleRow, SCHEMA_VERSION } from "./report.ts";
import { parseRun, renderTable } from "./table.ts";

const demo: PathDefinition = { id: "demo", rank: 1, ranked: "Launch", action: "Do the demo", run: async () => {} };
const host = { class: "8 vCPU, 8 GiB, x86_64, Linux test", cpuCount: 8, memoryGiB: 8, arch: "x86_64", kernel: "test", cpu: "test" };

function rowsFor(variant: string, wallA: number, wallB: number): SampleRow[] {
	const side = (name: string, wall: number): SampleRow[] =>
		Array.from({ length: 10 }, (_, index): SampleRow => ({
			variant,
			run: index + 1,
			side: name,
			ok: true,
			actions: 1,
			metrics: { wallMs: [wall], cpuMs: [10], peakRssMb: [200], readCalls: [5], screenPaints: [1] },
		}));
	return [...side("A", wallA), ...side("B", wallB)];
}

function turnRows(variant: string, turn1: readonly [number, number], turn2: readonly [number, number]): SampleRow[] {
	const side = (name: string, first: number, second: number): SampleRow[] =>
		Array.from({ length: 10 }, (_, index): SampleRow => ({
			variant,
			run: index + 1,
			side: name,
			ok: true,
			actions: 2,
			metrics: {
				wallMs: [first, second],
				turn1Ms: [first],
				turn2Ms: [second],
				cpuMs: [10],
				peakRssMb: [200],
				readCalls: [5],
				modelContextChars: [1000],
			},
		}));
	return [...side("A", turn1[0], turn2[0]), ...side("B", turn1[1], turn2[1])];
}

function turnAndSettleRows(
	variant: string,
	turn1: readonly [number, number],
	turn2: readonly [number, number],
	settle1: readonly [number, number],
	settle4: readonly [number, number],
	ordinary: readonly [number, number],
): SampleRow[] {
	const rows: SampleRow[] = [];
	for (const side of ["A", "B"] as const) {
		const pick = (pair: readonly [number, number]): number => (side === "A" ? pair[0] : pair[1]);
		for (let index = 0; index < 10; index++) {
			rows.push({
				variant,
				run: index + 1,
				side,
				ok: true,
				actions: 2,
				metrics: {
					wallMs: [pick(turn1), pick(turn2)],
					turn1Ms: [pick(turn1)],
					turn2Ms: [pick(turn2)],
					settle1Ms: [pick(settle1)],
					settle2Ms: [pick(ordinary)],
					settle3Ms: [pick(ordinary)],
					settle4Ms: [pick(settle4)],
					settle5Ms: [pick(ordinary)],
					settle6Ms: [pick(ordinary)],
					settleOrdinaryMs: [pick(ordinary)],
					cpuMs: [10],
					peakRssMb: [200],
					readCalls: [5],
					modelContextChars: [1000],
				},
			});
		}
	}
	return rows;
}

function reportWith(rows: readonly SampleRow[]): Report {
	return {
		schemaVersion: SCHEMA_VERSION,
		mode: "timing",
		startedAt: "2026-12-25T00:00:00.000Z",
		runs: 20,
		seed: 1,
		sides: "ABBA",
		commits: { senpi: "a", omo: "b" },
		omoEngine: "1.0.0",
		runtimes: { bun: "1.5.0", node: null },
		host,
		load: { before: [0, 0, 0], after: [0, 0, 0] },
		paths: [reportPath(demo, [...rows])],
	};
}

describe("report sides", () => {
	test("summarizes every side of a variant", () => {
		const report = reportPath(demo, rowsFor("v", 100, 104));
		const variant = report.variants.v;
		expect(variant?.samples).toBe(20);
		expect(variant?.sides?.A?.samples).toBe(10);
		expect(variant?.sides?.B?.metrics.wallMs?.p50).toBe(104);
	});
});

describe("renderTable", () => {
	test("renders one row per path and variant with n per side, counts and the limit verdict", () => {
		const run = reportWith([...rowsFor("v", 100, 104), ...rowsFor("w", 100, 106)]);
		const parsed = parseRun(JSON.stringify(run), "demo.json");
		expect(parsed.length).toBe(1);
		const table = renderTable([parsed]);
		const lines = table.split("\n");
		const inside = lines.find((line) => line.startsWith("| demo | v |"));
		const outside = lines.find((line) => line.startsWith("| demo | w |"));
		expect(inside).toContain("| 10/10 |");
		expect(inside).toContain("syscr 5.00");
		expect(inside).toContain("4.00 ms (4.0%, limit 5.00 ms)");
		expect(inside?.endsWith("| inside |")).toBe(true);
		expect(outside).toContain("6.00 ms (6.0%, limit 5.00 ms)");
		expect(outside?.endsWith("| unusable |")).toBe(true);
		expect(table).toContain("2 rows, 1 inside the limit, 1 unusable.");
		expect(table).toContain("Unusable (reported by counted work): demo / w");
	});

	test("prints one row per turn with that turn's own limit check", () => {
		const run = reportWith(turnRows("s", [100, 102], [200, 250]));
		const table = renderTable([parseRun(JSON.stringify(run), "demo.json")]);
		const first = table.split("\n").find((line) => line.startsWith("| demo | s, turn 1 |"));
		const second = table.split("\n").find((line) => line.startsWith("| demo | s, turn 2 |"));
		expect(first).toContain("| 100.0 |");
		expect(first?.endsWith("| inside |")).toBe(true);
		expect(second).toContain("| 200.0 |");
		expect(second).toContain("50.0 ms (25.0%, limit 10.0 ms)");
		expect(second?.endsWith("| unusable |")).toBe(true);
		expect(table).toContain("2 rows, 1 inside the limit, 1 unusable.");
	});

	test("prints turn 1 and turn 4 settles and the ordinary-turn settle, never the single middle settles", () => {
		const run = reportWith(
			turnAndSettleRows("s", [100, 102], [200, 250], [500, 520], [700, 710], [550, 600]),
		);
		const table = renderTable([parseRun(JSON.stringify(run), "demo.json")]);
		const lines = table.split("\n");
		expect(lines.find((line) => line.startsWith("| demo | s, turn 1 |"))?.endsWith("| inside |")).toBe(true);
		expect(lines.find((line) => line.startsWith("| demo | s, turn 2 |"))?.endsWith("| unusable |")).toBe(true);
		expect(lines.find((line) => line.startsWith("| demo | s, turn 1 settle |"))?.endsWith("| inside |")).toBe(true);
		expect(lines.find((line) => line.startsWith("| demo | s, turn 4 settle |"))?.endsWith("| inside |")).toBe(true);
		expect(lines.find((line) => line.startsWith("| demo | s, settle, ordinary turn |"))?.endsWith("| unusable |")).toBe(true);
		expect(lines.find((line) => line.startsWith("| demo | s, turn 2 settle |"))).toBeUndefined();
		expect(lines.find((line) => line.startsWith("| demo | s, turn 3 settle |"))).toBeUndefined();
		expect(lines.find((line) => line.startsWith("| demo | s, turn 5 settle |"))).toBeUndefined();
		expect(lines.find((line) => line.startsWith("| demo | s, turn 6 settle |"))).toBeUndefined();
		expect(table).toContain("5 rows, 3 inside the limit, 2 unusable.");
	});
});
