import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import promptPresetExtension from "../../src/core/extensions/builtin/prompt-preset/index.ts";
import { DefaultResourceLoader, type ResourceLoader } from "../../src/core/resource-loader.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, type Harness } from "./harness.ts";

const CUSTOM_PROMPT = "Custom base prompt.";
const APPENDS = ["First CLI append.", "Second CLI append."];
const JOINED_APPENDS = APPENDS.join("\n\n");
// Established preset sentinels (same tokens the model-switch suite pins).
const GPT_55_PRESET_SENTINEL = "outcome-first";
const OPUS_47_PRESET_SENTINEL = "full set rather than the first item";

async function createPresetLoader(overrides: {
	systemPrompt?: string;
	appendSystemPrompt?: string[];
}): Promise<ResourceLoader> {
	const extensionsResult = await createTestExtensionsResult([promptPresetExtension]);
	return {
		...createTestResourceLoader({ extensionsResult }),
		getSystemPrompt: () => overrides.systemPrompt,
		getAppendSystemPrompt: () => overrides.appendSystemPrompt ?? [],
	};
}

describe("prompt preset vs user system-prompt overrides", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("keeps the user's custom system prompt on a preset model turn", async () => {
		// given
		const harness = await createHarness({
			models: [{ id: "gpt-5.5", name: "GPT 5.5", reasoning: true }],
			resourceLoader: await createPresetLoader({ systemPrompt: CUSTOM_PROMPT, appendSystemPrompt: APPENDS }),
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("ok")]);

		// when
		await harness.session.prompt("hi");

		// then
		expect(harness.session.systemPrompt).toBe(`${CUSTOM_PROMPT}\n\n${JOINED_APPENDS}`);
		expect(harness.session.systemPrompt).not.toContain(GPT_55_PRESET_SENTINEL);
	});

	it("reapplies user appends after the preset replaces the base prompt", async () => {
		// given
		const harness = await createHarness({
			models: [{ id: "gpt-5.5", name: "GPT 5.5", reasoning: true }],
			resourceLoader: await createPresetLoader({ appendSystemPrompt: APPENDS }),
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("ok")]);

		// when
		await harness.session.prompt("hi");

		// then
		expect(harness.session.systemPrompt).toContain(GPT_55_PRESET_SENTINEL);
		expect(harness.session.systemPrompt.endsWith(`\n\n${JOINED_APPENDS}`)).toBe(true);
	});

	it("still applies the preset on a turn when no user overrides exist", async () => {
		// given
		const harness = await createHarness({
			models: [{ id: "gpt-5.5", name: "GPT 5.5", reasoning: true }],
			resourceLoader: await createPresetLoader({}),
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("ok")]);

		// when
		await harness.session.prompt("hi");

		// then
		expect(harness.session.systemPrompt).toContain(GPT_55_PRESET_SENTINEL);
	});

	it("keeps the user's custom system prompt across a model switch to a preset model", async () => {
		// given
		const harness = await createHarness({
			models: [
				{ id: "gpt-5.5", name: "GPT 5.5", reasoning: true },
				{ id: "claude-opus-4-7", name: "Opus 4.7", reasoning: true },
			],
			resourceLoader: await createPresetLoader({ systemPrompt: CUSTOM_PROMPT }),
		});
		harnesses.push(harness);
		const opus = harness.getModel("claude-opus-4-7");
		if (!opus) throw new Error("Missing test model: claude-opus-4-7");

		// when
		const promptChange = await harness.session.setModel(opus);

		// then
		expect(promptChange).toBeUndefined();
		expect(harness.session.systemPrompt).toBe(CUSTOM_PROMPT);
		expect(harness.session.systemPrompt).not.toContain(OPUS_47_PRESET_SENTINEL);
	});

	it("reapplies user appends after the preset prompt on model switch", async () => {
		// given
		const harness = await createHarness({
			models: [
				{ id: "gpt-5.5", name: "GPT 5.5", reasoning: true },
				{ id: "claude-opus-4-7", name: "Opus 4.7", reasoning: true },
			],
			resourceLoader: await createPresetLoader({ appendSystemPrompt: APPENDS }),
		});
		harnesses.push(harness);
		const opus = harness.getModel("claude-opus-4-7");
		if (!opus) throw new Error("Missing test model: claude-opus-4-7");

		// when
		const promptChange = await harness.session.setModel(opus);

		// then
		expect(promptChange?.systemPromptName).toBe("claude-opus-4-7");
		expect(harness.session.systemPrompt).toContain(OPUS_47_PRESET_SENTINEL);
		expect(harness.session.systemPrompt.endsWith(`\n\n${JOINED_APPENDS}`)).toBe(true);
	});

	// #9381: an explicit empty custom system prompt (e.g. a 0-byte --system-prompt file) must still suppress presets.
	it.each([
		{ label: "standalone empty override", appendSystemPrompt: undefined, expected: "" },
		{ label: "empty override with appends", appendSystemPrompt: APPENDS, expected: `\n\n${JOINED_APPENDS}` },
	])(
		"keeps an empty custom system prompt ($label) on a preset model turn",
		async ({ appendSystemPrompt, expected }) => {
			// given
			const harness = await createHarness({
				models: [{ id: "gpt-5.5", name: "GPT 5.5", reasoning: true }],
				resourceLoader: await createPresetLoader({ systemPrompt: "", appendSystemPrompt }),
			});
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("ok")]);

			// when
			await harness.session.prompt("hi");

			// then
			expect(harness.session.systemPrompt).toBe(expected);
			expect(harness.session.systemPrompt).not.toContain(GPT_55_PRESET_SENTINEL);
		},
	);

	// #9381: switching to another preset model must keep an empty custom system prompt instead of restoring a preset.
	it("keeps an empty custom system prompt across a model switch to a preset model", async () => {
		// given
		const harness = await createHarness({
			models: [
				{ id: "gpt-5.5", name: "GPT 5.5", reasoning: true },
				{ id: "claude-opus-4-7", name: "Opus 4.7", reasoning: true },
			],
			resourceLoader: await createPresetLoader({ systemPrompt: "" }),
		});
		harnesses.push(harness);
		const opus = harness.getModel("claude-opus-4-7");
		if (!opus) throw new Error("Missing test model: claude-opus-4-7");

		// when
		const promptChange = await harness.session.setModel(opus);

		// then
		expect(promptChange).toBeUndefined();
		expect(harness.session.systemPrompt).toBe("");
		expect(harness.session.systemPrompt).not.toContain(OPUS_47_PRESET_SENTINEL);
	});

	// #9381: end-to-end DefaultResourceLoader boundary for a 0-byte --system-prompt file on a preset model.
	it("suppresses the model preset when DefaultResourceLoader loads a 0-byte --system-prompt file", async () => {
		// given
		const tempDir = mkdtempSync(join(tmpdir(), "senpi-9381-test-"));
		try {
			const emptyPromptFile = join(tempDir, "empty.md");
			writeFileSync(emptyPromptFile, "");
			const agentDir = join(tempDir, "agent");
			const settingsManager = SettingsManager.inMemory({ enabledBuiltinExtensions: ["prompt-preset"] });
			const loader = new DefaultResourceLoader({
				cwd: tempDir,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				systemPrompt: emptyPromptFile,
				appendSystemPrompt: ["APPEND"],
			});
			await loader.reload();

			const harness = await createHarness({
				models: [{ id: "claude-opus-5-5", name: "Opus 5.5", reasoning: true }],
				resourceLoader: loader,
			});
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("ok")]);

			// when
			await harness.session.prompt("hi");

			// then
			expect(loader.getSystemPrompt()).toBe("");
			expect(harness.session.systemPrompt).toBe("\n\nAPPEND");
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
