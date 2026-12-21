import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { TODO_TOOL_DESCRIPTION } from "../../src/core/extensions/builtin/todotools/prompt.ts";
import { TODO_PARAMS_SCHEMA } from "../../src/core/extensions/builtin/todotools/tools/todo.ts";

// The call forms in TODO_TOOL_DESCRIPTION are what models copy, so each one must be a payload the
// schema accepts. Assertions target structure/parseability, never full sentences.

const lines = TODO_TOOL_DESCRIPTION.split("\n");

/** The balanced `{...}` span starting at each `{"op"` in the text. */
function callForms(text: string): string[] {
	const forms: string[] = [];
	for (let start = text.indexOf('{"op"'); start !== -1; start = text.indexOf('{"op"', start + 1)) {
		let depth = 0;
		for (let end = start; end < text.length; end++) {
			if (text[end] === "{") depth++;
			if (text[end] === "}") depth--;
			if (depth === 0) {
				forms.push(text.slice(start, end + 1));
				break;
			}
		}
	}
	return forms;
}

describe("todo prompt guidance", () => {
	it("teaches the plan, finish, and add call forms as payloads the schema accepts", () => {
		const forms = callForms(TODO_TOOL_DESCRIPTION).map((form) => JSON.parse(form));
		expect(forms.map((form) => form.op)).toEqual(["init", "done", "append"]);
		for (const form of forms) expect(Value.Check(TODO_PARAMS_SCHEMA, form), JSON.stringify(form)).toBe(true);
	});

	it("marks append phase as optional", () => {
		const appendLine = lines.find((line) => line.includes('"op":"append"'));
		expect(appendLine, "append call form must exist in TODO_TOOL_DESCRIPTION").toBeDefined();
		expect(appendLine ?? "", "append phase must be marked optional").toContain('optional "phase"');
	});

	it("does not advertise auto-correction in the description", () => {
		expect(TODO_TOOL_DESCRIPTION.toLowerCase()).not.toContain("auto-correct");
	});
});
