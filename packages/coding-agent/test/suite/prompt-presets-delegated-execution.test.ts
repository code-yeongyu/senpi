import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	DELEGATED_EXECUTION_RULE,
	DIET_DELEGATED_EXECUTION_RULE,
	HUMAN_GATE_RULE,
} from "../../src/core/dynamic-prompt/delegated-execution.ts";
import {
	AUTO_RESOLVED_PRESET_NAMES,
	presetCoreName,
} from "../../src/core/extensions/builtin/prompt-preset/contract.ts";
import { GPT6_ASTRA_RULES } from "../../src/core/extensions/builtin/prompt-preset/gpt-6-astra.ts";
import { buildDynamicSystemPrompt, resolvePreset } from "../../src/core/extensions/builtin/prompt-preset/public.ts";
import type { PromptPresetName } from "../../src/core/extensions/builtin/prompt-preset/settings.ts";

function makeModel(id = "synthetic"): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
	};
}

const RULE_TABLE_CORES = new Set(["gpt-6.2", "gpt-6.3", "deepseek-v4-1-flash"]);

function occurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

const ALL_PRESETS: readonly PromptPresetName[] = ["auto", "gpt-5", ...AUTO_RESOLVED_PRESET_NAMES];

describe("delegated-execution prompt contract (senpi#10311)", () => {
	it.each(ALL_PRESETS)("%s renders its authorization and human-gate contract exactly once", (promptPreset) => {
		const options = {
			cwd: "/repo",
			selectedTools: ["read", "eval", "request_user_input"],
			toolSnippets: {},
			promptGuidelines: [],
			contextFiles: [],
			skills: [],
		};
		const resolved = resolvePreset(makeModel(), { promptPreset }, options);
		const prompt = resolved?.prompt ?? buildDynamicSystemPrompt(options);
		const core = resolved ? presetCoreName(resolved.name) : undefined;

		if (core && RULE_TABLE_CORES.has(core)) {
			expect(resolved?.renderedRuleIds).toContain("approval-last");
			expect(resolved?.renderedRuleIds).toContain("user-stops");
			return;
		}
		if (core === "gpt-6-astra") {
			const approval = GPT6_ASTRA_RULES.find((rule) => rule.id === "approval-last");
			const askChannel = GPT6_ASTRA_RULES.find((rule) => rule.id === "ask-channel");
			expect(approval).toBeDefined();
			expect(askChannel).toBeDefined();
			expect(occurrences(prompt, approval?.directive ?? "")).toBe(1);
			expect(occurrences(prompt, askChannel?.directive ?? "")).toBe(1);
			return;
		}
		expect(
			occurrences(prompt, DELEGATED_EXECUTION_RULE) + occurrences(prompt, DIET_DELEGATED_EXECUTION_RULE),
			promptPreset,
		).toBe(1);
		expect(occurrences(prompt, HUMAN_GATE_RULE), promptPreset).toBe(1);
	});
});
