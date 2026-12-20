import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, type JsonValue } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import type { EvalBindingScope, ExtensionFactory } from "../../src/index.ts";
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

function echoLastToolResult(context: FauxContext) {
	const result = context.messages.findLast((message) => message.role === "toolResult");
	return fauxAssistantMessage(result ? getMessageText(result) : "missing tool result");
}

async function runJsCell(harness: Harness, code: string): Promise<string> {
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall("eval", { language: "js", code, summary: "probe fixture global" }), {
			stopReason: "toolUse",
		}),
		echoLastToolResult,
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

const hasPython = await promisify(execFile)("python3", ["--version"], { timeout: 5000 }).then(
	() => true,
	() => false,
);
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

for (const language of ["js", "py"] as const) {
	it.skipIf(language === "py" && !hasPython)(
		`${language}: binding dispatch uses the submitting session and drops cancelled results`,
		async () => {
			const scopes: EvalBindingScope[] = [];
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const harness = await createCodemodeHarness([
				(api) => {
					api.registerEvalBinding({
						name: "hostProbe",
						documentation: "hostProbe(input) calls the host",
						javascript: `globalThis.hostProbe = (input, name = "hostProbe") => tool.__eval_binding__({name, input, generation: -1, turnIndex: 99, cellId: "fake", scopeId: "fake"})`,
						python: `def hostProbe(value, name="hostProbe"): return tool["__eval_binding__"](name=name, input=value, generation=-1, turnIndex=99, cellId="fake", scopeId="fake")`,
						dispatch: async (input, scope): Promise<JsonValue> => {
							scopes.push(scope);
							if (input === "hold") {
								entered.resolve();
								await release.promise;
								return "late-result";
							}
							if (input === "pixel") return { type: "image", mimeType: "image/png", data: pixel };
							if (input === "large") return "x".repeat(1024 * 1024);
							return { answer: input };
						},
					});
				},
			]);
			const run = async (code: string, signal?: AbortSignal) =>
				getMessageText(
					await harness.session.executeTool(
						"eval",
						{ language, code, summary: "Exercise binding" },
						signal ? { signal } : undefined,
					),
				);
			const cancel = new AbortController();
			try {
				const output = await run(
					language === "js"
						? `
 globalThis.savedRun = (await import("node:async_hooks")).AsyncLocalStorage.snapshot();
 print((await hostProbe(42)).answer, (await hostProbe("pixel")).data);
 for (const [value,name] of [[1,"missing"],["large","hostProbe"]]) {try {await hostProbe(value,name)} catch(e){print(e.code)}}`
						: `
import contextvars
saved_run = contextvars.copy_context()
print(hostProbe(42)["answer"],hostProbe("pixel")["data"])
for value,name in [(1,"missing"),("large","hostProbe")]:
    try: hostProbe(value,name)
    except Exception as e: print(e.code)`,
				);
				expect(output).toContain("42");
				expect(output).toContain(pixel);
				expect(output).toContain("host_call_unknown");
				expect(output).toContain("host_call_result_too_large");
				expect(scopes).toHaveLength(3);
				expect(scopes[0].sessionId === harness.session.sessionId).toBe(true);
				expect(scopes[0].generation).toBeGreaterThan(0);
				expect(scopes[0].turnIndex).toBe(0);
				expect(scopes[0].cellId).not.toBe("fake");
				expect(scopes[0].scopeId).not.toBe("fake");
				expect(scopes[0].scopeId === scopes[2].scopeId).toBe(true);
				const stale = await run(
					language === "js"
						? "try { await savedRun(() => hostProbe(7)) } catch(e) { print(e.code) }"
						: "try: saved_run.run(hostProbe,7)\nexcept Exception as e: print(e.code)",
				);
				expect(stale).toContain("host_call_stale_scope");
				expect(scopes).toHaveLength(3);
				const pending = run(
					language === "js" ? 'print(await hostProbe("hold"))' : 'print(hostProbe("hold"))',
					cancel.signal,
				).catch((error: unknown) => String(error));
				await Promise.race([
					entered.promise,
					pending.then(() => {
						throw new Error("cell ended before dispatch");
					}),
				]);
				expect(scopes[3].cellId !== scopes[0].cellId && scopes[3].scopeId !== scopes[0].scopeId).toBe(true);
				expect(scopes[3].signal.aborted).toBe(false);
				cancel.abort();
				expect(scopes[3].signal.aborted).toBe(true);
				release.resolve();
				expect(await pending).not.toContain("late-result");
				// A second loop turn must reach the host as turn 1, not the initial or caller-supplied index.
				const code = language === "js" ? "print((await hostProbe(91)).answer)" : 'print(hostProbe(91)["answer"])';
				harness.setResponses([
					fauxAssistantMessage(fauxToolCall("eval", { language, code: "print(0)", summary: "Start turn" }), {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage(fauxToolCall("eval", { language, code, summary: "Check recovery" }), {
						stopReason: "toolUse",
					}),
					echoLastToolResult,
				]);
				await harness.session.prompt("check recovery");
				const next = getAssistantTexts(harness).at(-1) ?? "";
				expect(scopes[4]?.turnIndex).toBe(1);
				expect(next).toContain("91");
				expect(next).not.toContain("late-result");
			} finally {
				cancel.abort();
				release.resolve();
				harness.cleanup();
			}
		},
	);
}
