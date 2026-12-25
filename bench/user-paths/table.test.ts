import { describe, expect, test } from "bun:test";
import type { PathDefinition } from "./path.ts";
import { reportPath, type Report, type SampleRow, SCHEMA_VERSION } from "./report.ts";
import { parseRun, renderTable } from "./table.ts";

const demo: PathDefinition = { id: "demo", rank: 3, action: "Do the demo", run: async () => {} };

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
		const run: Report = {
			schemaVersion: SCHEMA_VERSION,
			mode: "timing",
			startedAt: "2026-12-25T00:00:00.000Z",
			runs: 20,
			seed: 1,
			sides: "ABBA",
			commits: { senpi: "a", omo: "b" },
			omoEngine: "1.0.0",
			runtimes: { bun: "1.5.0", node: null },
			machine: { cpuCount: 8, cpu: "test", kernel: "test" },
			load: { before: [0, 0, 0], after: [0, 0, 0] },
			paths: [reportPath(demo, [...rowsFor("v", 100, 104), ...rowsFor("w", 100, 106)])],
		};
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
		expect(outside?.endsWith("| outside |")).toBe(true);
		expect(table).toContain("2 rows, 1 inside the limit, 1 outside.");
		expect(table).toContain("Outside: demo / w");
	});
});
