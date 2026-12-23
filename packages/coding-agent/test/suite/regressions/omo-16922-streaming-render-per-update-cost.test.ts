import { Text, type TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { renderStreamingPatchCall } from "../../../src/core/extensions/builtin/gpt-apply-patch/streaming-render.ts";
import type {
	ApplyPatchRenderState,
	ApplyPatchTheme,
	ParsedPatch,
} from "../../../src/core/extensions/builtin/gpt-apply-patch/types.ts";
import type { ToolDefinition } from "../../../src/core/extensions/types.ts";
import { ToolExecutionComponent } from "../../../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";

// Regression for https://github.com/code-yeongyu/oh-my-openagent/issues/16922: every streamed
// apply_patch delta re-renders the tool card, so any pass over the whole input per render makes a
// long patch cost O(n^2) over the stream.

const THEME: ApplyPatchTheme = { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t, inverse: (t) => t };

function addPatch(lines: readonly string[]): string {
	return `*** Begin Patch\n*** Add File: src/big.ts\n${lines.map((line) => `+${line}`).join("\n")}\n*** End Patch\n`;
}

function renderPatch(input: string, state: ApplyPatchRenderState): string {
	return renderStreamingPatchCall({ input }, THEME, state)?.render(120).join("\n") ?? "";
}

afterEach(() => vi.restoreAllMocks());

describe("apply_patch streaming render does no whole-input pass per update", () => {
	test("a delta to a long added file never splits the file body", () => {
		const lines = Array.from({ length: 2000 }, (_, i) => `line ${i} ${"x".repeat(100)}`);
		const input = addPatch(lines);
		const cut = input.indexOf("+line 1999");
		const state: ApplyPatchRenderState = {};
		renderPatch(input.slice(0, cut), state);

		const split = vi.spyOn(String.prototype, "split");
		const out = renderPatch(input.slice(0, cut + 20), state);

		const longest = Math.max(0, ...split.mock.contexts.map((receiver) => String(receiver).length));
		expect(longest).toBeLessThan(4096);
		expect(out).toContain("• Added src/big.ts (+1999 -0)");
		expect(out).toContain("+1987 lines above");
	});

	test("a delta to a long update hunk reads only the visible tail of its lines", () => {
		let reads = 0;
		const counted = (values: string[]) =>
			new Proxy(values, {
				get(target, property, receiver) {
					if (typeof property === "string" && /^\d+$/.test(property)) reads++;
					return Reflect.get(target, property, receiver);
				},
			});
		const newLines = Array.from({ length: 5000 }, (_, i) => `new ${i}`);
		const hunk: ParsedPatch = {
			type: "update",
			filePath: "src/a.ts",
			chunks: [
				{
					changeContexts: counted(["fn"]),
					oldLines: counted(["old"]),
					newLines: counted(newLines),
					contextLineIndices: [],
					isEndOfFile: false,
					addedCount: newLines.length,
					removedCount: 1,
				},
			],
		};
		const state: ApplyPatchRenderState = {
			streamingInput: "*** Begin Patch\n",
			streamingParser: { pushDelta: () => [hunk], getLiveHunks: () => [hunk], getPartialLine: () => "" },
		};

		const out = renderPatch("*** Begin Patch\n*", state);

		expect(reads).toBeLessThanOrEqual(12);
		expect(out).toContain("• Edited src/a.ts (+5000 -1)");
		expect(out).toContain("+4990 lines above");
		expect(out).toContain("+ new 4999");
	});

	test("rendering delta by delta shows exactly what one render of the whole input shows", () => {
		const input = [
			"*** Begin Patch",
			"*** Add File: src/a.ts",
			...Array.from({ length: 30 }, (_, i) => (i % 7 === 0 ? "+" : `+added ${i}`)),
			"*** Update File: src/b.ts",
			"@@ first",
			" keep",
			"-gone",
			"+came",
			"@@ second",
			...Array.from({ length: 20 }, (_, i) => `+more ${i}`),
			"*** End Patch",
			"",
		].join("\n");
		const streamed: ApplyPatchRenderState = {};
		let last = "";
		for (let end = 7; end < input.length; end += 7) last = renderPatch(input.slice(0, end), streamed);
		last = renderPatch(input, streamed);

		expect(last).toBe(renderPatch(input, {}));
		expect(last).toContain("• Added src/a.ts (+25 -0)");
		expect(last).toContain("• Edited src/b.ts (+21 -1)");
	});
});

describe("a tool card with a working renderer never builds the generic fallback", () => {
	beforeAll(() => initTheme("dark"));

	function card(renderCall: ToolDefinition["renderCall"], args: unknown): ToolExecutionComponent {
		const definition: ToolDefinition = {
			name: "custom_tool",
			label: "custom_tool",
			description: "custom tool",
			parameters: Type.Any(),
			execute: async () => ({ content: [], details: {} }),
		};
		Reflect.set(definition, "renderCall", renderCall);
		return new ToolExecutionComponent(
			"custom_tool",
			"call-16922",
			args,
			{},
			definition,
			{ requestRender: () => {} } as TUI,
			process.cwd(),
		);
	}

	test("streamed argument updates do not serialize the arguments", () => {
		const passed = new Set<object>();
		const args = (input: string) => {
			const value = { input };
			passed.add(value);
			return value;
		};
		const stringify = vi.spyOn(JSON, "stringify");
		const component = card(() => new Text("custom call", 0, 0), args("a"));
		for (const input of ["ab", "abc", "abcd"]) {
			component.updateArgs(args(input));
			component.render(120);
		}
		expect(stringify.mock.calls.filter(([value]) => passed.has(value as object))).toEqual([]);
		expect(stripAnsi(component.render(120).join("\n"))).toContain("custom call");
	});

	test("a renderer that fails while rendering still shows the arguments", () => {
		const component = card(
			() => ({
				render: () => {
					throw new Error("broken");
				},
				invalidate: () => {},
			}),
			{ input: "visible-arg" },
		);
		expect(stripAnsi(component.render(120).join("\n"))).toContain("visible-arg");
	});
});
