import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { catalogModel } from "../../../../ai/test/catalog-model.ts";
import { toCanonical } from "../../../src/core/extensions/builtin/ask-user/schema.ts";
import { createAskUserTool } from "../../../src/core/extensions/builtin/ask-user/tool.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";

// senpi#9850: Kimi K3 called a tool with a parameter named `required` with no arguments in 7 of 40 calls, and in none
// of 40 when the parameter had another name. The question tool had one, so the person never saw the question.
const questions = [{ question: "Which one?", header: "Pick", multiSelect: false, id: "pick", options: undefined }];
const codexQuestions = [
	{
		id: "pick",
		question: "Which one?",
		header: "Pick",
		options: ["A", "B"].map((label) => ({ label, description: "d" })),
	},
];
const calls = {
	claude: { questions, waitForAnswer: true },
	codex: { questions: codexQuestions, wait_for_answer: true },
} as const;

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function parameterNames(schema: unknown): string[] {
	if (typeof schema !== "object" || schema === null) return [];
	const { properties } = schema as { properties?: Record<string, unknown> };
	const own = properties === undefined ? [] : Object.keys(properties);
	return [...own, ...Object.values(schema).flatMap(parameterNames)];
}

describe("a tool parameter named required (senpi#9850)", () => {
	it("is in no built-in tool", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "senpi-9850-"));
		roots.push(cwd);
		const agentDir = join(cwd, "agent");
		const settingsManager = SettingsManager.inMemory({});
		const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noSkills: true });
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: catalogModel("anthropic", "anthropic-messages"),
			settingsManager,
			sessionManager: SessionManager.inMemory(cwd),
			resourceLoader,
		});
		try {
			await session.bindExtensions({});
			const tools = session.getAllTools();

			expect(tools.map((tool) => tool.name)).toContain("ask_user_question");
			expect(
				tools.filter((tool) => parameterNames(tool.parameters).includes("required")).map((tool) => tool.name),
			).toEqual([]);
		} finally {
			session.dispose();
		}
	});

	it.each([
		["claude", "answerRequired"],
		["codex", "answer_required"],
	] as const)("%s questions take %s, and the old name keeps its meaning", (variant, name) => {
		const tool = createAskUserTool(variant, {} as ExtensionAPI, {} as Parameters<typeof createAskUserTool>[2]);

		expect(parameterNames(tool.parameters)).toContain(name);
		expect(parameterNames(tool.parameters)).not.toContain("required");
		expect(toCanonical(variant, { ...calls[variant], [name]: true }).required).toBe(true);
		expect(toCanonical(variant, { ...calls[variant], required: true }).required).toBe(true);
		expect(toCanonical(variant, calls[variant]).required).toBeUndefined();
		expect(tool.prepareArguments?.({ ...calls[variant], required: true })).toEqual({
			...calls[variant],
			[name]: true,
		});
	});
});
