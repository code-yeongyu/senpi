import { describe, expect, it } from "vitest";
import {
	capCacheBreakpoints,
	countCacheBreakpoints,
	MAX_ANTHROPIC_CACHE_BREAKPOINTS,
} from "../src/api/anthropic-cache-breakpoints.ts";

const marker = { type: "ephemeral" } as const;

function request() {
	return {
		system: [{ type: "text", text: "SYSTEM", cache_control: marker }],
		tools: [{ name: "read", cache_control: marker }],
		messages: [
			{ role: "user", content: [{ type: "text", text: "oldest", cache_control: marker }] },
			{ role: "assistant", content: [{ type: "text", text: "older", cache_control: marker }] },
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "t1",
						content: [{ type: "text", text: "r", cache_control: marker }],
					},
				],
			},
			{ role: "user", content: [{ type: "text", text: "latest", cache_control: marker }] },
		],
	};
}

describe("Anthropic cache breakpoint cap (senpi#8628)", () => {
	it("counts markers on system, tools, turns and inside tool results", () => {
		expect(countCacheBreakpoints(request())).toBe(6);
	});

	it("drops the oldest turn markers first and keeps system, tools and the latest checkpoints", () => {
		const capped = request();
		capCacheBreakpoints(capped);

		expect(countCacheBreakpoints(capped)).toBe(MAX_ANTHROPIC_CACHE_BREAKPOINTS);
		expect(capped.system[0]).toHaveProperty("cache_control");
		expect(capped.tools[0]).toHaveProperty("cache_control");
		expect(capped.messages[3]?.content[0]).toHaveProperty("cache_control");
		expect(JSON.stringify(capped.messages[2])).toContain("cache_control");
		expect(capped.messages[0]?.content[0]).not.toHaveProperty("cache_control");
		expect(capped.messages[1]?.content[0]).not.toHaveProperty("cache_control");
	});

	it("leaves a request within the limit unchanged", () => {
		const within = {
			system: "SYSTEM",
			messages: [{ role: "user", content: [{ type: "text", text: "q", cache_control: marker }] }],
		};
		const before = JSON.stringify(within);
		capCacheBreakpoints(within);
		expect(JSON.stringify(within)).toBe(before);
	});
});
