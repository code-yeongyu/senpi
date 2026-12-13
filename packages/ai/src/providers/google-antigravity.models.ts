// Static snapshot from pi-mono 40c6eabb (see NOTICE). Access depends on the approved account and project.
import { CLOUD_CODE_DAILY } from "../google-cloud-code-endpoints.ts";
import type { Model, ThinkingLevelMap } from "../types.ts";

export function googleAntigravityModels(userAgent: string): Model<"google-generative-ai">[] {
	const catalog: readonly [string, string, boolean, number, number][] = [
		["claude-opus-4-5-thinking", "Claude Opus 4.5 Thinking", true, 200000, 64000],
		["claude-opus-4-6-thinking", "Claude Opus 4.6 Thinking", true, 200000, 128000],
		["claude-sonnet-4-5", "Claude Sonnet 4.5", false, 200000, 64000],
		["claude-sonnet-4-5-thinking", "Claude Sonnet 4.5 Thinking", true, 200000, 64000],
		["claude-sonnet-4-6", "Claude Sonnet 4.6", true, 200000, 64000],
		["gemini-3-flash", "Gemini 3 Flash", true, 1048576, 65535],
		["gemini-3.1-pro-high", "Gemini 3.1 Pro High", true, 1048576, 65535],
		["gemini-3.1-pro-low", "Gemini 3.1 Pro Low", true, 1048576, 65535],
		["gpt-oss-120b-medium", "GPT-OSS 120B Medium", false, 131072, 32768],
	];
	const pro: ThinkingLevelMap = {
		off: null,
		minimal: null,
		low: "low",
		medium: null,
		high: "high",
		xhigh: null,
		max: null,
	};
	const flash: ThinkingLevelMap = { ...pro, minimal: "minimal", medium: "medium" };
	return catalog.map(([id, name, reasoning, contextWindow, maxTokens]) => ({
		id,
		name: name + " (Antigravity)",
		api: "google-generative-ai",
		provider: "google-antigravity",
		baseUrl: CLOUD_CODE_DAILY,
		input: id.startsWith("gpt-") ? ["text"] : ["text", "image"],
		contextWindow,
		maxTokens,
		reasoning,
		...(id.startsWith("gemini-") && { thinkingLevelMap: id.includes("pro") ? pro : flash }),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		headers: { "User-Agent": userAgent },
	}));
}
