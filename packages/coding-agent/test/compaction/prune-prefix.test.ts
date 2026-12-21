import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { expect, it } from "vitest";
import { estimateTotalTokens, pruneOldMessagesToBudget } from "../../src/core/compaction/overflow-retry.ts";

// oh-my-openagent#17361: bound work rather than timing a loaded CI runner.
it("prunes a long plain history with linear message visits and keeps the exact fitting suffix", () => {
	let visits = 0;
	const messages = Array.from({ length: 512 }, (_, timestamp): AgentMessage => ({
		get role(): "user" {
			visits++;
			return "user";
		},
		content: "a plain request",
		timestamp,
	}));
	const suffix = messages.slice(-8);
	const budget = estimateTotalTokens(suffix);
	visits = 0;
	const kept = pruneOldMessagesToBudget(messages, budget);
	expect(visits).toBeLessThan(40 * messages.length);
	expect(kept).toEqual(suffix);
	expect(messages).toHaveLength(512);
	expect(pruneOldMessagesToBudget(messages, 0)).toEqual(messages.slice(-1));
});
