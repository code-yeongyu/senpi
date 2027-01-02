import { describe, expect, test } from "bun:test";
import { pairOrder, pairSteps } from "./pairing.ts";

describe("pairOrder", () => {
	test("gives ABBA over four pairs and flips on every even pair", () => {
		expect(pairSteps(4).map((step) => step.order.join(""))).toEqual(["AB", "BA", "AB", "BA"]);
		expect(pairSteps(4).map((step) => step.order.join("")).join("")).toBe("ABB AABBA".replace(" ", ""));
		expect(pairOrder(1)).toEqual(["A", "B"]);
		expect(pairOrder(2)).toEqual(["B", "A"]);
	});

	test("keeps the pair numbers in order", () => {
		expect(pairSteps(3).map((step) => step.pair)).toEqual([1, 2, 3]);
	});
});
