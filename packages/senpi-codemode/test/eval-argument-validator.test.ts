import { type JsonObject, validateToolArguments } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { createEvalTool } from "../src/tool/eval-tool.ts";
import type { EvalLanguage } from "../src/tool/types.ts";
import { FakeKernel, FakeManager, result } from "./eval/fakes.ts";

type EvalTool = ReturnType<typeof createEvalTool>;

interface ValidationLine {
	readonly field: string;
	readonly message: string;
	readonly keyword: string;
}

function buildTool(started: readonly EvalLanguage[] = [], py = true): EvalTool {
	return createEvalTool({
		enabledLanguages: { js: true, py, rb: false, jl: false },
		kernelManager: Object.assign(new FakeManager([["js", new FakeKernel([result("cell-1", "1", 1)])]]), {
			startedLanguages: () => started,
		}),
		cellTimeoutSeconds: 30,
		executeTool: vi.fn(),
	});
}

function validate(tool: EvalTool, args: JsonObject): unknown {
	return validateToolArguments(
		{ name: "eval", description: "eval", parameters: tool.parameters },
		{ type: "toolCall", id: "call-1", name: "eval", arguments: args },
	);
}

// The generic validator's message for the same call: the eval schema under a fresh identity has no registered validator.
function genericMessage(tool: EvalTool, args: JsonObject): string {
	const parameters = tool.parameters;
	const generic = Object.create(Object.getPrototypeOf(parameters), Object.getOwnPropertyDescriptors(parameters));
	try {
		validateToolArguments(
			{ name: "eval", description: "eval", parameters: generic },
			{ type: "toolCall", id: "call-1", name: "eval", arguments: args },
		);
	} catch (error) {
		if (error instanceof Error) return error.message;
		throw error;
	}
	throw new Error("expected generic eval validation to fail");
}

function failureMessage(tool: EvalTool, args: JsonObject): string {
	try {
		validate(tool, args);
	} catch (error) {
		if (error instanceof Error) return error.message;
		throw error;
	}
	throw new Error("expected eval validation to fail");
}

// The protocol-validator formatter emits one "  - <field>: <message> (<keyword>)" line per error.
function validationLines(tool: EvalTool, args: JsonObject): ValidationLine[] {
	try {
		validate(tool, args);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return error.message
			.split("\n")
			.slice(1)
			.map((line) => {
				const match = /^ {2}- ([^:]+): (.*) \(([a-z]+)\)$/u.exec(line);
				if (!match) throw new Error(`unstructured validation line: ${line}`);
				return { field: match[1], message: match[2], keyword: match[3] };
			});
	}
	throw new Error("expected eval validation to fail");
}

// senpi#5138: a run call missing a run field must get the eval-specific error, not the anyOf branch dump.
describe("eval argument validator", () => {
	const tool = buildTool();
	// Code with no language markers, so an omitted language stays missing with js and py enabled (senpi#5154).
	const run = { language: "py", code: "1 + 1", summary: "Add one and one." };

	it("reports a missing language first, naming the enabled languages", () => {
		const actions: JsonObject[] = [{}, { action: "run" }];
		for (const action of actions) {
			const lines = validationLines(tool, { code: run.code, summary: run.summary, ...action });
			expect(lines.map(({ field, keyword }) => ({ field, keyword }))).toEqual([
				{ field: "language", keyword: "required" },
			]);
			expect(lines[0]?.message).toContain('"js", "py"');
		}
	});

	it("reports every missing run field, in language, code, summary order, and nothing else", () => {
		expect(validationLines(tool, { action: "run" }).map(({ field }) => field)).toEqual([
			"language",
			"code",
			"summary",
		]);
		expect(validationLines(tool, { language: "py" }).map(({ field }) => field)).toEqual(["code", "summary"]);
		expect(validationLines(tool, { ...run, language: null }).map(({ field }) => field)).toEqual(["language"]);
	});

	it("accepts complete runs with the same argument coercion as before", () => {
		expect(validate(tool, run)).toEqual(run);
		expect(validate(tool, { ...run, action: "run", timeout: "30", reset: null })).toEqual({
			...run,
			action: "run",
			timeout: 30,
		});
	});

	// senpi#6618: a quoting slip such as `"js\""` must not surface the anyOf dump.
	it("recovers an enabled language from quote and whitespace junk, and treats any other junk as omitted", () => {
		for (const [language, recovered] of [
			['js"', "js"],
			["'py'", "py"],
			[" `js` \n", "js"],
		] as const) {
			expect(validate(tool, { ...run, language })).toEqual({ ...run, language: recovered });
		}
		for (const language of ["javascript", 'rb"', '""']) {
			const lines = validationLines(tool, { ...run, language });
			expect(lines.map(({ field, keyword }) => ({ field, keyword }))).toEqual([
				{ field: "language", keyword: "required" },
			]);
			// Execution infers an omitted language itself, so none is left in the validated arguments (senpi#9333).
			const inferable = { code: "const total = 1 + 1;", summary: run.summary };
			expect(validate(tool, { ...inferable, language })).toEqual(inferable);
		}
	});

	// senpi#6618: a wrong name says which language was meant, so neither the session nor the enabled set may override it.
	it("refuses a name that is no language instead of guessing it from the session or the enabled languages", () => {
		const call = { code: "print(1 + 1)", summary: run.summary };
		for (const guessing of [buildTool(["py"]), buildTool(["js"]), buildTool([], false)]) {
			// The omitted language is filled here, so only the wrong name makes the difference.
			expect(validate(guessing, call)).toEqual(call);
			expect(validate(guessing, { ...call, language: "" })).toEqual(call);
			for (const language of ["javascript", "python", "ruby", "bash", '"ruby"']) {
				const lines = validationLines(guessing, { ...call, language });
				expect(lines.map(({ field, keyword }) => ({ field, keyword }))).toEqual([
					{ field: "language", keyword: "required" },
				]);
			}
		}
		const marked = { code: "const total = 1 + 1;", summary: run.summary };
		expect(validate(buildTool(["py"]), { ...marked, language: "ruby" })).toEqual(marked);
	});

	// senpi#9330: cell_id addresses a cell for peek and stop; a run never reads it, so an empty one must not refuse the run.
	it("runs a call that carries an empty cell_id, dropping the field", () => {
		const actions: JsonObject[] = [{}, { action: "run" }];
		for (const action of actions) {
			expect(validate(tool, { ...run, ...action, cell_id: "" })).toEqual({ ...run, ...action });
		}
		// The shape seen in the field: language omitted but inferable, every optional field filled, cell_id empty.
		const filled = { code: 'JSON.parse("1")', summary: run.summary, timeout: 300, on_timeout: "error", reset: false };
		expect(validate(tool, { ...filled, cell_id: "" })).toEqual(filled);
	});

	it("keeps list, peek and stop validating without run fields", () => {
		expect(validate(tool, { action: "list" })).toEqual({ action: "list" });
		for (const action of ["peek", "stop"]) {
			expect(validate(tool, { action, cell_id: "cell-1" })).toEqual({ action, cell_id: "cell-1" });
		}
	});

	it("reports every other invalid call with the generic validator's exact message", () => {
		const invalid: JsonObject[] = [
			{ action: "peek" },
			{ action: "stop" },
			// senpi#9330: peek and stop need the id, so an empty one is still refused there.
			{ action: "peek", cell_id: "" },
			{ action: "stop", cell_id: "" },
			{ action: "list", reset: "x" },
			{ action: "bogus" },
			{ ...run, language: "rb" },
			{ ...run, timeout: "abc" },
			// senpi#9330: a dropped cell_id stands only for a run that validates; this one reports what was sent.
			{ ...run, timeout: "abc", cell_id: "" },
		];
		for (const args of invalid) {
			const message = failureMessage(tool, args);
			expect(message).toBe(genericMessage(tool, args));
			expect(message).toContain(`\n\nReceived arguments:\n${JSON.stringify(args, null, 2)}`);
		}
	});
});
