import { type JsonObject, validateToolArguments } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { classifyEvalCode, inferEvalLanguage } from "../src/tool/eval-language-inference.ts";
import { parseEvalRequest } from "../src/tool/eval-request.ts";
import { createEvalTool } from "../src/tool/eval-tool.ts";
import type { EnabledEvalLanguages, EvalLanguage } from "../src/tool/types.ts";
import { FakeKernel, FakeManager, fakeExtensionContext, result } from "./eval/fakes.ts";

const TWO_LANGUAGE_TEACHING_ERROR = 'eval run requires language: one of "js", "py"';

type EvalTool = ReturnType<typeof createEvalTool>;

// `started` is what the session's kernel manager reports: the languages a cell has asked a kernel for so far.
function buildSession(enabledLanguages: EnabledEvalLanguages, started: readonly EvalLanguage[] = []) {
	const kernels = {
		js: new FakeKernel([result("cell-1", "1", 1)]),
		py: new FakeKernel([result("cell-1", "1", 1)]),
	};
	const tool = createEvalTool({
		enabledLanguages,
		kernelManager: Object.assign(new FakeManager(Object.entries(kernels)), { startedLanguages: () => started }),
		cellTimeoutSeconds: 30,
		executeTool: vi.fn(),
	});
	return { tool, kernels };
}

function buildTool(enabledLanguages: EnabledEvalLanguages): EvalTool {
	return buildSession(enabledLanguages).tool;
}

function validateWith(tool: EvalTool, args: JsonObject): JsonObject {
	return validateToolArguments(
		{ name: "eval", description: "eval", parameters: tool.parameters },
		{ type: "toolCall", id: "call-1", name: "eval", arguments: args },
	);
}

function validate(enabledLanguages: EnabledEvalLanguages, args: JsonObject): unknown {
	return validateWith(buildTool(enabledLanguages), args);
}

// The agent loop validates a call and then executes a copy of the validated arguments (the prepared pipeline freezes
// them), so a fact recorded on the validated object itself never reaches the tool (senpi#9333).
async function runAsTheLoopDoes(tool: EvalTool, args: JsonObject): Promise<string> {
	const frozen = structuredClone(validateWith(tool, args));
	const output = await tool.execute("cell-1", frozen, undefined, undefined, fakeExtensionContext());
	const [first] = output.content;
	return first?.type === "text" ? first.text : "";
}

const JS_AND_PY: EnabledEvalLanguages = { js: true, py: true, rb: false, jl: false };
const JS_ONLY: EnabledEvalLanguages = { js: true, py: false, rb: false, jl: false };
const PY_ONLY: EnabledEvalLanguages = { js: false, py: true, rb: false, jl: false };

// A cell that omits language is filled only when the kernel is unambiguous; any conflicting signal fills nothing.
describe("classifyEvalCode", () => {
	it.each([
		["def main():\n    return 1", "py"],
		["    def helper(x):\n        return x", "py"],
		["import os\nos.getcwd()", "py"],
		["import os.path as osp, sys", "py"],
		["from pathlib import Path\nPath('.').resolve()", "py"],
		["const r = await read('a.txt')\nr", "js"],
		["let total = 0\ntotal", "js"],
		["[1, 2].map((x) => x * 2)", "js"],
		["console.log(1)", "js"],
		["return await tool.grep({ pattern: 'x' })", "js"],
		['import { join } from "node:path"\njoin("a", "b")', "js"],
		// `print(` is a prelude helper in both runtimes, so only the JS-only forms around it decide.
		["print(await read('a.txt'))", "js"],
		["print(JSON.stringify(data))", "js"],
		["print(Object.keys(x))", "js"],
		[`print(\`a \${b}\`)`, "js"],
		["print(await tool.grep({ pattern: 'x' }))", "js"],
		["const x = 1\nprint(x)", "js"],
		["import fs from 'node:fs'\nprint(fs)", "js"],
	] as const)("classifies %j as %s", (code, language) => {
		expect(classifyEvalCode(code)).toBe(language);
	});

	it.each([
		["no markers at all", "1 + 1"],
		["no markers at all", "return 1"],
		["print alone, shared by both runtimes", "print(result)"],
		["print of a call, shared by both runtimes", "print(len('abc'))"],
		["JS const beside a Python True", "const s = 'True'"],
		["python def beside a trailing brace", "def f():\n    return {\n    }"],
		["python import beside an arrow", "import os\nf = lambda: 1  # => one"],
		["python def beside console.log", "def f():\n    console.log(1)"],
		["print with a JS statement terminator", "print(1);"],
		["print beside a JS null", "print(null)"],
		["JS const beside a Python None", "const x = None"],
		["arrow beside a Python block header", "if ok:\n    xs.map((x) => x)"],
	] as const)("refuses to classify %s", (_label, code) => {
		expect(classifyEvalCode(code)).toBeUndefined();
	});
});

describe("inferEvalLanguage", () => {
	it("fills the only enabled language whatever the code says", () => {
		expect(inferEvalLanguage("def f():\n    pass", ["js"])).toEqual({
			language: "js",
			basis: "only-enabled-language",
		});
		expect(inferEvalLanguage("1 + 1", ["py"])).toEqual({ language: "py", basis: "only-enabled-language" });
	});

	it("fills from code markers only when exactly js and py are enabled", () => {
		expect(inferEvalLanguage("import os", ["js", "py"])).toEqual({ language: "py", basis: "code-markers" });
		expect(inferEvalLanguage("console.log(1)", ["js", "py"])).toEqual({ language: "js", basis: "code-markers" });
		expect(inferEvalLanguage("1 + 1", ["js", "py"])).toBeUndefined();
		expect(inferEvalLanguage("import os", ["js", "py", "rb"])).toBeUndefined();
		expect(inferEvalLanguage(undefined, ["js", "py"])).toBeUndefined();
	});

	// senpi#9338: a cell with no sign of the other language runs where the session's state lives.
	it.each([
		["1 + 1", "js"],
		["print(result)", "py"],
		["total += 1;", "js"],
	] as const)("fills %j as the session's only language, %s", (code, started) => {
		expect(inferEvalLanguage(code, ["js", "py"], [started])).toEqual({
			language: started,
			basis: "session-language",
		});
	});

	it.each([
		["no language has run yet", "1 + 1", []],
		["both languages have run", "1 + 1", ["js", "py"]],
		["the code shows a Python sign in a js session", "x = None", ["js"]],
		["the code shows a JS sign in a py session", "total += 1;", ["py"]],
	] as const)("leaves an ambiguous cell unfilled when %s", (_label, code, started) => {
		expect(inferEvalLanguage(code, ["js", "py"], started)).toBeUndefined();
	});

	it("prefers the code markers over the session language", () => {
		expect(inferEvalLanguage("import os", ["js", "py"], ["js"])).toEqual({ language: "py", basis: "code-markers" });
	});
});

describe("parseEvalRequest language inference", () => {
	it("fills the only enabled language and says it was inferred", () => {
		expect(parseEvalRequest({ code: "1 + 1", summary: "Add" }, ["js"])).toEqual({
			language: "js",
			code: "1 + 1",
			summary: "Add",
			language_inferred: "only-enabled-language",
		});
	});

	it.each([
		["import json\nprint(json.dumps({}))", "py"],
		["const xs = await tool.read({ path: 'a' })", "js"],
	] as const)("fills %j as %s when js and py are enabled", (code, language) => {
		expect(parseEvalRequest({ code, summary: "Run" }, ["js", "py"])).toMatchObject({
			language,
			language_inferred: "code-markers",
		});
	});

	it("keeps the teaching error when js and py are enabled and the markers conflict", () => {
		expect(() => parseEvalRequest({ code: "const s = 'True'", summary: "Run" }, ["js", "py"])).toThrow(
			TWO_LANGUAGE_TEACHING_ERROR,
		);
	});

	it("never changes an explicit language", () => {
		const request = parseEvalRequest({ language: "js", code: "def f():\n    pass", summary: "Run" }, ["js", "py"]);
		expect(request).toEqual({ language: "js", code: "def f():\n    pass", summary: "Run" });
	});

	it("fills an ambiguous cell with the session's only language and says so", () => {
		const request = parseEvalRequest({ code: "1 + 1", summary: "Add" }, ["js", "py"], { startedLanguages: ["py"] });
		expect(request).toEqual({ language: "py", code: "1 + 1", summary: "Add", language_inferred: "session-language" });
	});

	it("ignores an inference marker the caller sent", () => {
		const request = parseEvalRequest(
			{ language: "js", code: "1", summary: "One", language_inferred: "code-markers" },
			["js", "py"],
		);
		expect(request).toEqual({ language: "js", code: "1", summary: "One" });
	});
});

// Validation only decides whether the call may run. It leaves an inferable language absent, so execution infers it
// from whatever copy of the arguments it receives and reports it (senpi#9333).
describe("eval argument validation language inference", () => {
	it("accepts a run that omits the only enabled language and leaves the language to execution", () => {
		expect(validate(PY_ONLY, { code: "1 + 1", summary: "Add" })).toEqual({ code: "1 + 1", summary: "Add" });
	});

	it.each(["from os import path\npath.sep", "const sep = '/'\nsep"])(
		"accepts %j, whose markers decide the language, and leaves the language to execution",
		(code) => {
			const args = { action: "run", code, summary: "Run" };
			expect(validate(JS_AND_PY, args)).toEqual(args);
		},
	);

	it("accepts an ambiguous run only while the session has run one language", () => {
		const args = { code: "1 + 1", summary: "Add" };
		expect(validateWith(buildSession(JS_AND_PY, ["js"]).tool, args)).toEqual(args);
		for (const started of [[], ["js", "py"]] as const) {
			expect(() => validateWith(buildSession(JS_AND_PY, started).tool, args)).toThrow(TWO_LANGUAGE_TEACHING_ERROR);
		}
	});

	it("reports the missing language when the markers conflict", () => {
		expect(() => validate(JS_AND_PY, { code: "let s = None", summary: "Run" })).toThrow(TWO_LANGUAGE_TEACHING_ERROR);
	});

	it("never changes an explicit language", () => {
		const args = { language: "js", code: "import os", summary: "Run" };
		expect(validate(JS_AND_PY, args)).toEqual(args);
	});

	it("reports the caller's own arguments when a filled call still fails validation", () => {
		const args = { code: "1 + 1", summary: "Add", timeout: "abc" };
		const message = (() => {
			try {
				validate(PY_ONLY, args);
			} catch (error) {
				if (error instanceof Error) return error.message;
				throw error;
			}
			throw new Error("expected eval validation to fail");
		})();
		expect(message).toContain(`\n\nReceived arguments:\n${JSON.stringify(args, null, 2)}`);
		expect(message).not.toContain('"language"');
	});
});

// The line names the language that ran and why; its wording is free, these two facts are what a model acts on.
describe("eval tool reports an inferred language", () => {
	it("leads the result with the inference line when the only enabled language was omitted", async () => {
		expect(await runAsTheLoopDoes(buildTool(JS_ONLY), { code: "1", summary: "One" })).toMatch(
			/RAN AS JS \(ONLY ENABLED\)/u,
		);
	});

	// senpi#9333: the line was lost whenever the tool ran a copy of the validated arguments, as the agent loop does.
	it("leads the result with the inference line when the code markers decided the language", async () => {
		expect(await runAsTheLoopDoes(buildTool(JS_AND_PY), { code: "const one = 1\none", summary: "One" })).toMatch(
			/RAN AS JS \(CODE MARKERS\)/u,
		);
	});

	// senpi#9338
	it("runs an ambiguous cell in the session's only language and leads the result with the inference line", async () => {
		const { tool, kernels } = buildSession(JS_AND_PY, ["py"]);
		expect(await runAsTheLoopDoes(tool, { code: "1 + 1", summary: "Add" })).toMatch(/RAN AS PY \(SESSION\)/u);
		expect(kernels.py.runs.map((run) => run.code)).toEqual(["1 + 1"]);
		expect(kernels.js.runs).toEqual([]);
	});

	it.each([
		["the language was given", { language: "js", code: "1", summary: "One" }],
		[
			"the caller sent its own inference marker",
			{ language: "js", code: "1", summary: "One", language_inferred: "code-markers" },
		],
	])("adds no inference line when %s", async (_label, args) => {
		expect(await runAsTheLoopDoes(buildTool(JS_AND_PY), args)).not.toContain("RAN AS");
	});
});
