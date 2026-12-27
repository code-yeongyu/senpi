import { getModels, getProviders } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { resolvePreset, resolvePresetName } from "../../src/core/extensions/builtin/prompt-preset/presets.ts";

const AUTO = { promptPreset: "auto" } as const;

// senpi#9393: every Opus 5.6 id matched the generic `opus-5` marker and silently received the Opus 5 prompt.
describe("Claude Opus 5.6 prompt preset", () => {
	it.each([
		["claude-opus-5-6", "claude-opus-5-6"],
		["claude-opus-5.6", "claude-opus-5-6"],
		["claude-opus-5-6-20261221", "claude-opus-5-6"],
		["anthropic/claude-opus-5.6", "claude-opus-5-6"],
		["global.anthropic.claude-opus-5-6", "claude-opus-5-6"],
		["claude-opus-5-6@default", "claude-opus-5-6"],
		["Claude Opus 5.6", "claude-opus-5-6"],
		["claude-opus-5-5", "claude-opus-5-5"],
		["claude-opus-5", "claude-opus-5"],
		["claude-opus-5-20260701", "claude-opus-5"],
		["claude-sonnet-5-6", undefined],
	])("resolves %s to %s", (id, preset) => {
		expect(resolvePresetName({ id, provider: "anthropic" }, AUTO)).toBe(preset);
	});

	it("covers every Claude Opus 5.6 row of the built-in catalog", () => {
		const rows = getProviders()
			.flatMap((provider) => getModels(provider))
			.filter((model) => /opus-5[.-]6/.test(model.id.toLowerCase()));
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.filter((model) => resolvePresetName(model, AUTO) !== "claude-opus-5-6").map((row) => row.id)).toEqual(
			[],
		);
	});

	it("opens with the running product's name", () => {
		const preset = resolvePreset({ id: "claude-opus-5-6", provider: "anthropic" }, AUTO, { appName: "ProductX" });
		expect(preset?.prompt.split("\n", 1)[0]).toContain("ProductX");
	});
});
