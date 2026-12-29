import { getModels, getProviders } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { buildDynamicSystemPrompt, type PromptSurface } from "../../src/core/dynamic-prompt/build.ts";
import { resolvePreset, resolvePresetName } from "../../src/core/extensions/builtin/prompt-preset/presets.ts";
import { splitHandoffBlocks } from "../../src/core/handoff-block.ts";
import { BASELINE_OPTIONS, BASELINE_SURFACES } from "./prompt-presets-baseline-fixtures.ts";

const AUTO = { promptPreset: "auto" } as const;
const NEON = { id: "gemini-4-neon", provider: "google" };

/** Top-level `## ` sections and the trailing workstation block, keyed by heading. */
function sections(prompt: string): Map<string, string> {
	const parts = prompt.split(/\n(?=## |<workstation>)/);
	return new Map(
		parts.map((part, index) => [index === 0 ? "(preamble)" : (part.split("\n", 1)[0] ?? ""), part.trim()]),
	);
}

function render(surface: PromptSurface, selectedTools: string[]) {
	const input = { ...BASELINE_OPTIONS[1], selectedTools, surface };
	return {
		neon: sections(resolvePreset(NEON, AUTO, input)?.prompt ?? ""),
		base: sections(buildDynamicSystemPrompt({ ...input, sharedSections: "full" })),
	};
}

// senpi#8279
describe("Gemini 4 Neon prompt preset", () => {
	it.each([
		["gemini-4-neon", "gemini-4-neon"],
		["google/gemini-4-neon", "gemini-4-neon"],
		["google/gemini-4-neon:batch", "gemini-4-neon"],
		["gemini-4-neon-fast", "gemini-4-neon"],
		["gemini-4-neon-high", "gemini-4-neon"],
		["~google/gemini-neon-latest", "gemini-4-neon"],
		["Google: Gemini 4 Neon (batch)", "gemini-4-neon"],
		["gemini-4-argon", "gemini-4-argon"],
		["gemini-4", undefined],
		["gemini-4-neonx", undefined],
		["gemini-5-neon", undefined],
		["gemini-4-carbon", undefined],
		["gemini-4-hydrogen", undefined],
		["neon", undefined],
	])("resolves %s to %s", (id, preset) => {
		expect(resolvePresetName({ id, provider: "google" }, AUTO)).toBe(preset);
	});

	it("covers every Neon row of the built-in catalog and no other Gemini row", () => {
		const rows = getProviders()
			.flatMap((provider) => getModels(provider))
			.filter((model) => /gemini/i.test(`${model.id} ${model.name}`));
		const isNeon = (model: (typeof rows)[number]) => /neon/i.test(`${model.id} ${model.name}`);
		expect(rows.some(isNeon)).toBe(true);
		const wrong = rows.filter((model) => (resolvePresetName(model, AUTO) === "gemini-4-neon") !== isNeon(model));
		expect(wrong.map((model) => `${model.provider}/${model.id}`)).toEqual([]);
	});

	it("yields to a preset the user forces", () => {
		expect(resolvePresetName(NEON, { promptPreset: "gpt-5.2" })).toBe("gpt-5.2");
	});

	it.each(BASELINE_SURFACES)("changes only its own sections of the full shared prompt on %s", (surface) => {
		const { neon, base } = render(surface, ["read", "edit", "eval", "todo", "web_search"]);
		const changed = [...base.keys()].filter((key) => neon.get(key) !== base.get(key));
		const expected = ["## Style", "<workstation>"];
		if (surface === "terminal") expected.push("## Intent Gate");
		if (surface !== "chat") expected.push("## Handoff");
		expect(changed.sort()).toEqual(expected.sort());
		expect([...neon.keys()].filter((key) => !base.has(key))).toEqual(["## Search Grounding"]);
	});

	it("adds no search section without web_search", () => {
		expect(render("terminal", ["read", "edit"]).neon.has("## Search Grounding")).toBe(false);
	});

	it.each(["terminal", "app"] as const)("asks for a handoff the client can fold on %s", (surface) => {
		const handoff = render(surface, ["read", "todo"]).neon.get("## Handoff") ?? "";
		const template = handoff.split("\n\n").find((paragraph) => paragraph.startsWith("Ask:")) ?? "";
		const [segment, ...rest] = splitHandoffBlocks(template);
		expect(rest).toEqual([]);
		expect(segment).toMatchObject({ kind: "handoff", shape: "claude" });
		for (const slot of ["ask", "wanted", "forYou", "now", "next"]) expect(segment).toHaveProperty(slot);
	});
});
