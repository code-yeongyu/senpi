import { describe, expect, test } from "bun:test";
import { checkLimit, LIMIT_FLOOR_MS, LIMIT_SHARE, sideOfRun } from "./repeatability.ts";

describe("checkLimit", () => {
	test("allows a 5% difference of the smaller median above the 2 ms floor", () => {
		const inside = checkLimit(100, 104.9);
		expect(inside.allowedMs).toBeCloseTo(5);
		expect(inside.inside).toBe(true);
		expect(checkLimit(100, 105).inside).toBe(true);
		expect(checkLimit(100, 105.1).inside).toBe(false);
		expect(checkLimit(100, 95.1).inside).toBe(false);
		expect(LIMIT_SHARE).toBe(0.05);
	});

	test("uses the 2 ms floor for medians whose 5% is smaller", () => {
		expect(checkLimit(1, 2.9).inside).toBe(true);
		expect(checkLimit(1, 3.1).inside).toBe(false);
		expect(checkLimit(20, 22).allowedMs).toBe(LIMIT_FLOOR_MS);
		expect(checkLimit(20, 22.1).inside).toBe(false);
	});

	test("measures the share against the smaller median", () => {
		const check = checkLimit(104, 100);
		expect(check.differenceMs).toBe(4);
		expect(check.share).toBe(0.04);
	});
});

describe("sideOfRun", () => {
	test("repeats ABBA over the counted runs and gives seed runs no side", () => {
		const sides = "ABBA";
		expect(Array.from({ length: 8 }, (_, index) => sideOfRun(sides, index + 1))).toEqual([
			"A",
			"B",
			"B",
			"A",
			"A",
			"B",
			"B",
			"A",
		]);
		expect(sideOfRun(sides, 0)).toBeUndefined();
		expect(sideOfRun(sides, -1)).toBeUndefined();
		expect(sideOfRun(undefined, 1)).toBeUndefined();
	});
});
