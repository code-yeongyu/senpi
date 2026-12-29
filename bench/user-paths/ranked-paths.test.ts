import { describe, expect, test } from "bun:test";
import { loadPaths } from "./cli-support.ts";
import { mismatchedRanks, missingRankedPaths, RANKED_PATHS, rankedRank } from "./ranked-paths.ts";

describe("the 18 ranked paths of the plan", () => {
	test("are 18 distinct names in the plan's order", () => {
		expect(RANKED_PATHS.length).toBe(18);
		expect(new Set(RANKED_PATHS).size).toBe(18);
		expect(RANKED_PATHS[0]).toBe("Launch");
		expect(rankedRank("Quit")).toBe(15);
		expect(rankedRank("OpenCode and Codex plugin init and hooks")).toBe(18);
	});

	test("every driver names the ranked path it measures, with the plan's rank, and all 18 are covered", async () => {
		const paths = await loadPaths("all");
		expect(paths.length).toBeGreaterThanOrEqual(RANKED_PATHS.length);
		expect(missingRankedPaths(paths)).toEqual([]);
		expect(mismatchedRanks(paths)).toEqual([]);
	});

	test("names a ranked path no driver covers", async () => {
		const paths = (await loadPaths("all")).filter((path) => path.id !== "quit");
		expect(missingRankedPaths(paths)).toEqual(["Quit"]);
	});

	test("names a driver whose rank is not the plan's rank of its path", async () => {
		const paths = (await loadPaths("all")).map((path) => (path.id === "quit" ? { ...path, rank: 13 } : path));
		expect(mismatchedRanks(paths)).toEqual(["quit: rank 13, but \"Quit\" is 15"]);
	});
});
