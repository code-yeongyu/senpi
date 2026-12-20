import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import type { ExtensionFactory } from "../../src/index.ts";
import { createHarness, getAssistantTexts, getMessageText, type Harness } from "./harness.ts";

interface FauxContext {
	readonly messages: readonly { readonly role: string; readonly content?: unknown }[];
}

const FIXTURE_WINDOWS = [{ id: 7, title: "Fixture window" }];

// A search-exposed tool starts inactive; its kernel global must exist only once it is activated.
const fixtureTool: ExtensionFactory = (pi) => {
	pi.registerTool({
		name: "fx",
		label: "Fixture",
		description: "Fixture tool with kernel globals",
		exposure: "search",
		parameters: Type.Object({}),
		kernelPrelude: {
			javascript: "globalThis.fx = { windows: async () => JSON.parse((await tool.fx({})).text) };",
			python: "class _Fx:\n    def windows(self):\n        return tool.fx({})\nfx = _Fx()",
			documentation: "fx.windows() -> fixture windows",
			exports: ["fx"],
		},
		execute: async () => ({ content: [{ type: "text", text: JSON.stringify(FIXTURE_WINDOWS) }], details: {} }),
	});
};

async function createCodemodeHarness(extra: ExtensionFactory[] = []): Promise<Harness> {
	const tempDir = mkdtempSync(join(tmpdir(), "senpi-codemode-prelude-"));
	const loader = new DefaultResourceLoader({
		cwd: tempDir,
		agentDir: join(tempDir, "agent"),
		settingsManager: SettingsManager.inMemory({}),
		extensionFactories: [fixtureTool, ...extra],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await loader.reload();
	const harness = await createHarness({ resourceLoader: loader });
	await harness.session.bindExtensions({});
	return {
		...harness,
		cleanup() {
			harness.cleanup();
			rmSync(tempDir, { recursive: true, force: true });
		},
	};
}

async function runJsCell(harness: Harness, code: string): Promise<string> {
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall("eval", { language: "js", code, summary: "probe fixture global" }), {
			stopReason: "toolUse",
		}),
		(context: FauxContext) => {
			const toolResult = [...context.messages].reverse().find((message) => message.role === "toolResult");
			return fauxAssistantMessage(toolResult ? getMessageText(toolResult) : "missing tool result");
		},
	]);
	await harness.session.prompt("run eval");
	return getAssistantTexts(harness).at(-1) ?? "";
}

describe("bundled codemode consumes ToolDefinition.kernelPrelude", () => {
	it("installs an activated tool's global in the next eval cell", async () => {
		// Given
		const harness = await createCodemodeHarness();
		try {
			const inactive = await runJsCell(harness, "return typeof fx");
			harness.session.setActiveToolsByName([...harness.session.getActiveToolNames(), "fx"]);

			// When
			const active = await runJsCell(harness, "print(JSON.stringify(await fx.windows()))");

			// Then
			expect(inactive).toContain("undefined");
			expect(active).toContain(JSON.stringify(FIXTURE_WINDOWS));
		} finally {
			harness.cleanup();
		}
	});
});

it("installs a standalone binding in the first cell without registering a searchable or callable tool", async () => {
	const harness = await createCodemodeHarness([
		(api) => {
			api.registerEvalBinding({
				name: "zetaProbe",
				documentation: "zetaProbe() returns the fixture value",
				javascript: "globalThis.zetaProbe = () => 73",
				python: "def zetaProbe(): return 73",
				dispatch: async () => {
					throw new Error("bootstrap must not call the host");
				},
			});
		},
	]);
	try {
		const result = await runJsCell(
			harness,
			'print(JSON.stringify([zetaProbe(), (await tool_schema()).tools.includes("zetaProbe")]))',
		);
		expect(result).toContain("[73,false]");
		const tools = harness.session.getAllTools();
		expect(tools.find((tool) => tool.name === "eval")?.description).toContain("zetaProbe()");
		expect(tools.some((tool) => tool.name === "zetaProbe")).toBe(false);
		const search = await harness.session.executeTool("tool_search", { query: "zetaProbe" });
		expect(search.details).toMatchObject({ matched: [] });
		expect(search.details).not.toHaveProperty("evalOnly");
		await expect(harness.session.executeTool("zetaProbe", {})).rejects.toThrow(/Unknown tool zetaProbe/);
	} finally {
		harness.cleanup();
	}
});
