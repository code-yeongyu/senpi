import { describe, expect, test } from "bun:test";
import type { Summary } from "./report.ts";
import { judgedSettleRows, ORDINARY_SETTLE_METRIC, ordinarySettleOf, timedMetrics } from "./turn-rows.ts";

const summary = (p50: number): Summary => ({ n: 10, min: p50, p50, p95: p50 });

describe("the ordinary-turn settle rule", () => {
	test("takes the mean of turns 2, 3, 5 and 6 of one sample", () => {
		expect(ordinarySettleOf([100, 200, 300, 400, 500, 600])).toBe(400);
		expect(() => ordinarySettleOf([100, 200])).toThrow("missing settle for turn 3");
	});

	test("judges turn 1, turn 4 and the ordinary-turn mean, never the single middle settles", () => {
		const metrics: Readonly<Record<string, Summary>> = {
			wallMs: summary(100),
			turn1Ms: summary(100),
			turn2Ms: summary(200),
			turn3Ms: summary(300),
			turn4Ms: summary(400),
			turn5Ms: summary(500),
			turn6Ms: summary(600),
			settle1Ms: summary(700),
			settle2Ms: summary(800),
			settle3Ms: summary(900),
			settle4Ms: summary(1000),
			settle5Ms: summary(1100),
			settle6Ms: summary(1200),
			[ORDINARY_SETTLE_METRIC]: summary(1000),
			cpuMs: summary(10),
		};
		expect(timedMetrics(metrics)).toEqual([
			"turn1Ms",
			"turn2Ms",
			"turn3Ms",
			"turn4Ms",
			"turn5Ms",
			"turn6Ms",
			"settle1Ms",
			"settle4Ms",
			ORDINARY_SETTLE_METRIC,
		]);
		expect(judgedSettleRows(metrics).map((row) => row.label)).toEqual([
			"turn 1 settle",
			"turn 4 settle",
			"settle, ordinary turn",
		]);
	});
});
