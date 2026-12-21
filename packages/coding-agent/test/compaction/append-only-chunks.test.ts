import { describe, expect, it } from "vitest";
import {
	buildChunk,
	decisionFor,
	enforce,
	resolveWork,
	truncateUtf8,
	type BudgetConfig,
	type Slots,
} from "../../src/core/compaction/chunks/chunk-core.ts";
import {
	adoptLegacySummary,
	appendChunkLog,
	readChunkLog,
	renderLog,
} from "../../src/core/compaction/chunks/chunk-log.ts";
import { parseChunkAnswer } from "../../src/core/compaction/chunks/chunk-schema.ts";

const slots = (value: Partial<Slots> = {}): Slots => ({
	goal: [],
	decisions: [],
	facts: [],
	done: [],
	todo: [],
	forbidden: [],
	opaque: [],
	...value,
});
const budget: BudgetConfig = { maxLive: 2, batch: 2, cap: 1000, lowWater: 750 };

describe("append-only compaction chunks", () => {
	it("keeps earlier chunks byte-identical and adopts legacy summaries as opaque", () => {
		const legacy = adoptLegacySummary("old summary");
		const next = appendChunkLog(legacy, slots({ goal: ["new"] }), "", budget, () => 1);
		expect(next.chunks[0]?.text).toBe(legacy.chunks[0]?.text);
		expect(next.chunks[1]?.goal[0]?.text).toBe("new");
		expect(renderLog(next)).toBe(next.chunks.map((chunk) => chunk.text).join("\n\n"));
		expect(readChunkLog(next, renderLog(next))).toEqual(next);
	});
	it("rolls up and reconciles newer decisions and done items", () => {
		const one = appendChunkLog(
			undefined,
			slots({ decisions: [{ key: "mode", decision: "old" }], todo: ["t1"] }),
			"",
			budget,
			() => 1,
		);
		const two = appendChunkLog(
			one,
			slots({ decisions: [{ key: "mode", decision: "new" }], done: ["t1"] }),
			"",
			budget,
			() => 1,
		);
		const three = appendChunkLog(two, slots({ goal: ["third"] }), "", budget, () => 1);
		const head = three.chunks[0];
		expect(head?.kind).toBe("rollup");
		expect(head?.decisions[0]?.decision).toBe("new");
		expect(head?.todo).toHaveLength(0);
		expect(head?.done[0]?.id).toBe("t1");
	});
	it("evicts in the specified order and never splits UTF-8 anchors", () => {
		const anchor = truncateUtf8("가".repeat(3000), 64);
		expect(Buffer.byteLength(anchor)).toBeLessThanOrEqual(64);
		expect(anchor.endsWith("… [truncated]")).toBe(true);
		const enforced = enforce(
			[buildChunk(1, slots({ goal: ["g"], facts: ["f"], todo: ["t"], forbidden: ["x"], opaque: ["o"] }), "keep")],
			{ maxLive: 8, batch: 5, cap: 2, lowWater: 1 },
			() => 10,
		);
		expect(enforced.log[0]?.anchor).toBe("keep");
		expect(enforced.evicted[0]).toMatch(/^done|opaque|facts/);
	});
	it("validates provenance and rejects unknown done IDs", () => {
		const answer = JSON.stringify({
			goal: [],
			decisions: [],
			facts: ["`ERR_X`"],
			done: [{ id: "missing" }],
			todo: [],
			forbidden: [],
		});
		const result = parseChunkAnswer(answer, "ERR_X", 1, ["known"]);
		expect(result.slots).toBeUndefined();
		expect(result.errors.join(" ")).toContain("unknown done id");
	});
	it("keeps model queries coupled to the runtime chunk core", () => {
		const first = buildChunk(1, slots({ decisions: [{ key: "mode", decision: "old" }], todo: ["t1"] }), "request");
		const second = buildChunk(2, slots({ decisions: [{ key: "mode", decision: "new" }], done: ["t1"] }), "");
		expect(decisionFor([first, second], "mode")?.decision).toBe("new");
		expect(resolveWork([first, second]).todo).toHaveLength(0);
	});
});
