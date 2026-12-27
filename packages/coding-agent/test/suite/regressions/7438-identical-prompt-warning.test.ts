// Regression for senpi issue #7438: a tool that supports several agents writes one command into both project folders, so
// the two files are copies, and every start warned about a conflict between them.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";

const PROMPT = "---\ndescription: Fix one file\nargument-hint: <file>\n---\nFix this file: $ARGUMENTS\n";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "prompt-copies-"));
	vi.stubEnv("HOME", root);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

async function loadFixPrompt(current: string, legacy: string) {
	const cwd = join(root, "project");
	const winner = join(cwd, CONFIG_DIR_NAME, "prompts", "fix.md");
	const loser = join(cwd, ".pi", "prompts", "fix.md");
	for (const [path, text] of [
		[winner, current],
		[loser, legacy],
	] as const) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	}
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: join(root, "agent"),
		settingsManager: SettingsManager.inMemory({ disabledBuiltinExtensions: ["codemode"] }, { projectTrusted: true }),
	});
	await loader.reload();
	const { prompts, diagnostics } = loader.getPrompts();
	const loaded = prompts.filter((prompt) => prompt.name === "fix").map((prompt) => prompt.filePath);
	return { winner, loser, loaded, diagnostics };
}

it("loads one of two identical prompt files and reports no conflict", async () => {
	const { winner, loaded, diagnostics } = await loadFixPrompt(PROMPT, PROMPT);

	expect(loaded).toEqual([winner]);
	expect(diagnostics).toEqual([]);
});

it.each([
	["body", PROMPT.replace("Fix this file", "Explain this file")],
	["argument hint", PROMPT.replace("<file>", "<folder>")],
])("still reports two prompts of one name whose %s differs", async (_part, legacy) => {
	const { winner, loser, loaded, diagnostics } = await loadFixPrompt(PROMPT, legacy);

	expect(loaded).toEqual([winner]);
	expect(diagnostics).toMatchObject([
		{ type: "collision", collision: { name: "fix", winnerPath: winner, loserPath: loser } },
	]);
});
