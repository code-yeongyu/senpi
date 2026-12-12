import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { forwardsSummarizationTools } from "../src/core/extensions/builtin/compaction/speculative-summary.ts";

function model(api: string): Model<Api> {
	return {
		id: "test-model",
		name: "Test model",
		api: api as Api,
		provider: "test",
		baseUrl: "http://127.0.0.1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 32_768,
	};
}

describe("summarization tool forwarding", () => {
	it("keeps tools on the first attempt for every api", () => {
		expect(forwardsSummarizationTools(model("openai-completions"), false)).toBe(true);
		expect(forwardsSummarizationTools(model("anthropic-messages"), false)).toBe(true);
		expect(forwardsSummarizationTools(model("openai-completions"), undefined)).toBe(true);
	});

	it("drops tools on the tool-forbidden retry for openai-completions relays", () => {
		// zhipu coding-plan ignores toolChoice:"none" and answers with another tool
		// call, so the retry has to remove the tools themselves.
		expect(forwardsSummarizationTools(model("openai-completions"), true)).toBe(false);
	});

	it("keeps tools on the tool-forbidden retry for anthropic-messages", () => {
		// Anthropic rejects tool_use history without the tools param.
		expect(forwardsSummarizationTools(model("anthropic-messages"), true)).toBe(true);
	});
});
