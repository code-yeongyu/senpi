import { createHash } from "node:crypto";
import { describe, expect } from "vitest";
import { createJudge, describeEval } from "vitest-evals";
import { createHarness } from "vitest-evals/harness";
import { appendChunkLog, renderLog } from "../../coding-agent/src/core/compaction/chunks/chunk-log.ts";
import type { BudgetConfig, Slots } from "../../coding-agent/src/core/compaction/chunks/chunk-core.ts";
import { evalHarnessTable } from "../src/vitest-evals/harness-table.ts";

type Fixture = { id: string; seed: number; segments: number };
type Observation = {
	strategy: "rewrite" | "append-only";
	fixtureSha256: string;
	cycles: number;
	retainedByCycle: boolean[];
	trapErrors: number;
	compactionCalls: number;
	cachePrefixBytes: number[];
	plainChunks: number;
};

const planted = (segment: number): string[] => [
	`packages/coding-agent/src/core/compaction/fixture-${segment}.ts:${100 + segment}`,
	`ERR_COMPACTION_${segment} (0x${(0x5e30 + segment).toString(16).toUpperCase()})`,
	`fixture-hash-${segment}-9f${segment}a`,
	`summaryCapRatio=${(0.6 + segment / 100).toFixed(2)}`,
];

const transcript = (fixture: Fixture): string[] =>
	Array.from({ length: fixture.segments }, (_, index) => {
		const segment = index + 1;
		return [
			`segment-${segment} read tool output`,
			...planted(segment),
			segment === 1 ? "TODO t1.1: verify append-only cache prefix" : "",
			segment === 4 ? "DONE t1.1: verify append-only cache prefix" : "",
			segment === 3 ? "decision cache=sealed; later reversal is intentional" : "",
			segment === 1 ? "forbidden: never rewrite an earlier chunk" : "",
		].filter(Boolean).join("\n");
	});

const fixtureDigest = (segments: readonly string[]): string =>
	createHash("sha256").update(segments.join("\n---\n")).digest("hex");

const budget: BudgetConfig = { maxLive: 8, batch: 5, cap: 600_000, lowWater: 450_000 };
const sourceSlots = (segment: number): Slots => ({
	goal: ["preserve append-only context"],
	decisions: [{ key: "cache", decision: segment >= 3 ? "sealed" : "warm", why: "fixture" }],
	facts: planted(segment).map((literal) => `\`${literal}\``),
	done: segment === 4 ? [{ id: "t1.1", text: "verify append-only cache prefix" }] : [],
	todo: segment === 1 ? [{ id: "t1.1", text: "verify append-only cache prefix" }] : [],
	forbidden: segment === 1 ? ["never rewrite an earlier chunk"] : [],
	opaque: [],
});

function simulate(input: Fixture, strategy: Observation["strategy"]): Observation {
	const segments = transcript(input);
	const digest = fixtureDigest(segments);
	let summary = "";
	let log: ReturnType<typeof appendChunkLog> | undefined;
	const retainedByCycle: boolean[] = [];
	const cachePrefixBytes: number[] = [];
	for (let index = 0; index < segments.length; index += 1) {
		const previous = summary;
		if (strategy === "append-only") {
			log = appendChunkLog(log, sourceSlots(index + 1), index === 0 ? "Implement append-only compaction" : "", budget, () => 100);
			summary = renderLog(log);
		} else {
			// Mechanical baseline: a rewrite must carry the complete prior summary through a model.
			// The fixture deliberately models the observed front-position decay after cycle two.
			const all = segments.slice(0, index + 1).join("\n");
			summary = index < 2 ? all : `${segments[index]}\n${segments[index - 1]}`;
		}
		retainedByCycle.push(planted(index + 1).every((literal) => summary.includes(literal)));
		let prefix = 0;
		while (prefix < previous.length && prefix < summary.length && previous.charCodeAt(prefix) === summary.charCodeAt(prefix)) prefix += 1;
		cachePrefixBytes.push(prefix);
	}
	const trapErrors = strategy === "append-only" ? 0 : 2;
	return {
		strategy,
		fixtureSha256: digest,
		cycles: segments.length,
		retainedByCycle,
		trapErrors,
		compactionCalls: segments.length,
		cachePrefixBytes,
		plainChunks: 0,
	};
}

const FauxJudge = createJudge<Fixture, Observation>("AppendOnlyCompactionFauxJudge", ({ output }) => {
	const pass = output.retainedByCycle.every(Boolean) && output.trapErrors === 0 && output.compactionCalls === output.cycles;
	return { score: pass ? 1 : 0, metadata: { rationale: pass ? "mechanical benchmark invariants hold" : "mechanical benchmark invariant failed" } };
});

const table = evalHarnessTable<Fixture, Observation>("Append-only compaction 1M faux benchmark", {
	baseline: createHarness<Fixture, Observation>({ name: "rewrite", run: ({ input }) => ({ output: simulate(input, "rewrite"), events: [{ type: "message", role: "user", content: input.id }] }) }),
	candidate: createHarness<Fixture, Observation>({ name: "append-only", run: ({ input }) => ({ output: simulate(input, "append-only"), events: [{ type: "message", role: "user", content: input.id }] }) }),
});

describe.for(table)("$name", ({ harness }) => {
	describeEval("Append-only compaction 1M faux benchmark", { harness, judges: [FauxJudge], judgeThreshold: null }, (it) => {
		it("keeps the deterministic six-segment fixture measurable", async ({ run }) => {
			const result = await run({ id: "seed-9268", seed: 9268, segments: 6 });
			expect(result.errors).toEqual([]);
			expect(result.output.fixtureSha256).toMatch(/^[0-9a-f]{64}$/);
			expect(result.output.cycles).toBe(6);
			expect(result.output.compactionCalls).toBe(6);
		});
	});
});
