import { describe, expect, it } from "vitest";
import { appendOnlyCeiling, shouldTriggerAppendOnly } from "../../src/core/extensions/builtin/compaction/policy.ts";
import { buildPrompt } from "../../src/core/extensions/builtin/compaction/prompts.ts";

describe("append-only trigger policy", () => {
	it("prioritizes the hard ceiling", () => {
		expect(appendOnlyCeiling({ contextWindow: 1_000_000, reserveTokens: 40_000 })).toBe(960_000);
		expect(
			shouldTriggerAppendOnly({
				tokens: 960_000,
				contextWindow: 1_000_000,
				reserveTokens: 40_000,
				cacheTtlMs: 3_600_000,
				lastCacheTouchMs: Date.now(),
				nowMs: Date.now(),
				activeTurn: false,
				manual: false,
			}),
		).toBe("ceiling");
	});
	it("waits for a cold cache and minimum floor before idle compaction", () => {
		const base = {
			tokens: 250_000,
			contextWindow: 1_000_000,
			reserveTokens: 40_000,
			cacheTtlMs: 300_000,
			lastCacheTouchMs: 1_000_000,
			nowMs: 1_299_999,
			activeTurn: false,
			manual: false,
		};
		expect(shouldTriggerAppendOnly(base)).toBeUndefined();
		expect(shouldTriggerAppendOnly({ ...base, nowMs: 1_300_000 })).toBe("idle");
		expect(shouldTriggerAppendOnly({ ...base, tokens: 100_000, nowMs: 2_000_000 })).toBeUndefined();
	});
	it("blocks idle while a turn is active and supports manual compaction", () => {
		const base = {
			tokens: 500_000,
			contextWindow: 1_000_000,
			reserveTokens: 40_000,
			cacheTtlMs: 0,
			lastCacheTouchMs: 0,
			nowMs: 1_000_000,
			activeTurn: true,
			manual: false,
		};
		expect(shouldTriggerAppendOnly(base)).toBeUndefined();
		expect(shouldTriggerAppendOnly({ ...base, manual: true })).toBe("manual");
	});
});

describe("append-only prompt", () => {
	it("does not carry a previous-summary rewrite block", () => {
		const prompt = buildPrompt({ variant: "append-only", previousSummary: "secret old summary" });
		expect(prompt.user).not.toContain("<previous-summary>");
		expect(prompt.user).toContain("exactly one JSON object");
	});
});
