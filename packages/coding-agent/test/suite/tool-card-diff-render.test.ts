import { type Component, TICKER_GRID_MS, type TUI } from "@earendil-works/pi-tui";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createPatchDiff } from "../../src/core/extensions/builtin/gpt-apply-patch/patch-diff.ts";
import { truncatePreview } from "../../src/core/extensions/builtin/gpt-apply-patch/preview-format.ts";
import { createApplyPatchTool } from "../../src/core/extensions/builtin/gpt-apply-patch/tool.ts";
import { renderToolDiff } from "../../src/core/tools/diff-render.ts";
import { createEditToolDefinition } from "../../src/core/tools/edit.ts";
import { generateDiffString } from "../../src/core/tools/edit-diff.ts";
import { createWriteToolDefinition } from "../../src/core/tools/write.ts";
import { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import type {
	ToolExecutionResult,
	ToolRenderers,
} from "../../src/modes/interactive/components/tool-execution-types.ts";
import {
	getLanguageFromPath,
	highlightCode,
	initTheme,
	setTheme,
	theme,
} from "../../src/modes/interactive/theme/theme.ts";

// Tool cards reuse highlighted lines, rendered diff bodies, wrapped text and the streaming patch box across
// rebuilds; every reuse must render exactly what a card built fresh in the same state renders.

const ui = { requestRender: () => {} } as TUI;
const applyPatchTool = createApplyPatchTool();
const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet"];

function longLine(index: number): string {
	const length = 150 + ((index * 37) % 101);
	let line = `export const line${String(index).padStart(3, "0")} = "`;
	for (let word = index; line.length < length - 2; word += 3) line += `${WORDS[word % WORDS.length]} `;
	return `${line.slice(0, length - 2)}";`;
}

function lines(count: number, line: (index: number) => string): string {
	return Array.from({ length: count }, (_, index) => line(index)).join("\n");
}

type Fixture = { readonly name: string; readonly before: string; readonly after: string };

const FIXTURES: readonly Fixture[] = [
	// sisyphuslabs/doriterm#3866: a 137-line addition of 150-250 character lines that wrap at every width.
	{ name: "long added lines", before: "", after: lines(137, (i) => longLine(i + 1)) },
	{
		name: "cjk lines",
		before: lines(40, (i) => `const 라벨${i} = "東京 처리 ${i}"; // 設定 ${i}`),
		after: lines(40, (i) => `const 라벨${i} = "東京 처리 ${i % 7 === 0 ? i * 10 : i}"; // 設定 ${i}`),
	},
	{
		name: "many hunks",
		before: lines(300, (i) => `export const value${i} = compute(${i}, "row-${i}");`),
		after: lines(300, (i) =>
			i % 25 === 0
				? `export const value${i} = computeAll(${i}, "row-${i}", true);`
				: `export const value${i} = compute(${i}, "row-${i}");`,
		),
	},
	{
		// Block comments and multi-line template literals style right only when their lines are highlighted together; 48
		// lines keep every streamed write delta inside the 50-line prefix a write card highlights as one block.
		name: "multi-line tokens",
		before: "",
		after: lines(6, (i) =>
			[
				"/**",
				` * Streams batch ${i} into the table.`,
				" * Each row keeps its key.",
				" */",
				`export const query${i} = \``,
				"\tselect id, name",
				`\tfrom rows_${i}`,
				"`;",
			].join("\n"),
		),
	},
];

function patchText(fixture: Fixture): string {
	const header = fixture.before === "" ? "*** Add File: file.ts" : "*** Update File: file.ts";
	const before = fixture.before.split("\n");
	const after = fixture.after.split("\n");
	const body =
		fixture.before === ""
			? after.map((line) => `+${line}`)
			: before.flatMap((line, index) => (line === after[index] ? [] : ["@@", `-${line}`, `+${after[index]}`]));
	return ["*** Begin Patch", header, ...body, "*** End Patch"].join("\n");
}

type CardState = {
	args: unknown;
	argsComplete: boolean;
	executionStarted: boolean;
	result?: ToolExecutionResult;
	isPartial: boolean;
	expanded: boolean;
};

type Step = {
	readonly label: string;
	readonly widths: readonly number[];
	readonly apply: (card: ToolExecutionComponent, state: CardState) => void;
};

function buildCard(tool: string, state: CardState): ToolExecutionComponent {
	const definition = tool === "apply_patch" ? applyPatchTool : undefined;
	const card = new ToolExecutionComponent(tool, `${tool}-call`, state.args, {}, definition, ui, "/tmp/project");
	card.setExpanded(state.expanded);
	if (state.argsComplete) card.setArgsComplete();
	if (state.executionStarted) card.markExecutionStarted();
	if (state.result) card.updateResult(state.result, state.isPartial);
	return card;
}

function argsStep(args: unknown): Step {
	return {
		label: "args",
		widths: [80],
		apply: (card, state) => {
			state.args = args;
			card.updateArgs(args);
		},
	};
}

function resultStep(label: string, details: unknown, isPartial: boolean): Step {
	return {
		label,
		widths: isPartial ? [80, 40] : [40, 80, 120],
		apply: (card, state) => {
			const result: ToolExecutionResult = { content: [{ type: "text", text: "ok" }], details, isError: false };
			state.result = result;
			state.isPartial = isPartial;
			card.updateResult(result, isPartial);
		},
	};
}

function toggleStep(label: string, expanded: boolean, widths: readonly number[]): Step {
	return {
		label,
		widths,
		apply: (card, state) => {
			state.expanded = expanded;
			card.setExpanded(expanded);
		},
	};
}

function themeStep(label: string, name: string, widths: readonly number[]): Step {
	return {
		label,
		widths,
		apply: (card) => {
			setTheme(name);
			card.invalidate();
		},
	};
}

function prefixes(text: string): string[] {
	return [0.2, 0.45, 0.7, 1].map((share) => text.slice(0, Math.ceil(text.length * share)));
}

function lifecycle(tool: string, fixture: Fixture): { initialArgs: unknown; steps: Step[] } {
	const preview = createPatchDiff(fixture.before, fixture.after);
	const previewDetails = (diff: string) => ({
		preview: {
			files: [
				{
					filePath: "file.ts",
					operation: fixture.before === "" ? "add" : "update",
					diff,
					added: preview.added,
					removed: preview.removed,
				},
			],
			added: preview.added,
			removed: preview.removed,
		},
	});
	const streamed =
		tool === "write"
			? prefixes(fixture.after).map((content) => argsStep({ path: "file.ts", content }))
			: tool === "apply_patch"
				? prefixes(patchText(fixture)).map((input) => argsStep({ input }))
				: [];
	const results =
		tool === "apply_patch"
			? [
					resultStep("partial", previewDetails(preview.diff), true),
					resultStep("result", previewDetails(truncatePreview(preview.diff)), false),
				]
			: [
					resultStep(
						"result",
						tool === "edit" ? generateDiffString(fixture.before, fixture.after) : undefined,
						false,
					),
				];
	return {
		initialArgs:
			tool === "edit" ? { path: "file.ts" } : tool === "write" ? { path: "file.ts", content: "" } : { input: "" },
		steps: [
			...streamed,
			{ label: "redraw", widths: [80], apply: (card, state) => card.updateArgs(state.args) },
			toggleStep("expand while streaming", true, [80]),
			{ label: "invalidate while streaming", widths: [80, 40], apply: (card) => card.invalidate() },
			themeStep("light while streaming", "light", [80]),
			themeStep("dark while streaming", "dark", [80, 40]),
			toggleStep("collapse while streaming", false, [80]),
			{
				label: "args complete",
				widths: [80],
				apply: (card, state) => {
					state.argsComplete = true;
					card.setArgsComplete();
				},
			},
			{
				label: "execution started",
				widths: [80],
				apply: (card, state) => {
					state.executionStarted = true;
					card.markExecutionStarted();
				},
			},
			...results,
			toggleStep("expand", true, [80, 40]),
			toggleStep("collapse", false, [120]),
			{ label: "invalidate", widths: [80, 40], apply: (card) => card.invalidate() },
			themeStep("light", "light", [80, 40]),
			toggleStep("expand in light", true, [120, 80]),
			themeStep("dark", "dark", [120, 80]),
			toggleStep("collapse in dark", false, [40, 80]),
		],
	};
}

describe("tool card diff rendering", () => {
	beforeAll(() => {
		initTheme("dark");
	});
	afterAll(() => {
		setTheme("dark");
	});

	for (const tool of ["edit", "write", "apply_patch"]) {
		for (const fixture of FIXTURES) {
			test(`${tool} card with ${fixture.name} renders like a fresh card after every rebuild`, () => {
				const { initialArgs, steps } = lifecycle(tool, fixture);
				const state: CardState = {
					args: initialArgs,
					argsComplete: false,
					executionStarted: false,
					isPartial: false,
					expanded: false,
				};
				const card = buildCard(tool, state);
				try {
					for (const step of steps) {
						step.apply(card, state);
						const fresh = buildCard(tool, state);
						try {
							for (const width of step.widths) {
								expect(card.render(width), `${step.label} at width ${width}`).toEqual(fresh.render(width));
							}
						} finally {
							fresh.dispose();
						}
					}
				} finally {
					card.dispose();
					setTheme("dark");
				}
			});
		}
	}

	test("spinner steps leave a streaming edit-like card whose renderer does not draw the frame untouched", () => {
		vi.useFakeTimers();
		try {
			const [fixture] = FIXTURES;
			if (fixture === undefined) throw new Error("missing fixture");
			const cases: [string, ToolRenderers, unknown][] = [
				["edit", createEditToolDefinition("/tmp/project"), { path: "file.ts" }],
				["write", createWriteToolDefinition("/tmp/project"), { path: "file.ts", content: fixture.after }],
				["apply_patch", applyPatchTool, { input: patchText(fixture) }],
			];
			for (const [tool, definition, args] of cases) {
				let renderCalls = 0;
				let lineRenders = 0;
				let renderRequests = 0;
				const renderCall = definition.renderCall;
				if (!renderCall) throw new Error(`${tool} has no call renderer`);
				const countedComponents = new WeakSet<Component>();
				const counted: ToolRenderers = {
					...definition,
					renderCall: (renderArgs, renderTheme, context) => {
						renderCalls++;
						const component = renderCall(renderArgs, renderTheme, context);
						if (!countedComponents.has(component)) {
							countedComponents.add(component);
							const render = component.render.bind(component);
							component.render = (width) => {
								lineRenders++;
								return render(width);
							};
						}
						return component;
					},
				};
				const spyUi = {
					requestRender: () => {
						renderRequests++;
					},
				} as TUI;
				const card = new ToolExecutionComponent(tool, `${tool}-spin`, args, {}, counted, spyUi, "/tmp/project");
				const fresh = new ToolExecutionComponent(tool, `${tool}-fresh`, args, {}, definition, ui, "/tmp/project");
				try {
					const before = card.render(80);
					const callsBefore = renderCalls;
					const linesBefore = lineRenders;
					vi.advanceTimersByTime(80 * 10 + TICKER_GRID_MS);
					expect(renderCalls, `${tool} renders`).toBe(callsBefore);
					expect(renderRequests, `${tool} frame requests`).toBe(0);
					// A frame the card does not draw stays out of its render signature, so its cached lines still serve.
					expect(card.render(80), tool).toEqual(before);
					expect(lineRenders, `${tool} line renders`).toBe(linesBefore);
					expect(card.render(80), tool).toEqual(fresh.render(80));
				} finally {
					card.dispose();
					fresh.dispose();
				}
			}
		} finally {
			vi.useRealTimers();
		}
	});

	test("highlighted diff content follows the active theme and the file's language", () => {
		const content = 'def run(): return "x"  # note';
		try {
			for (const themeName of ["dark", "light", "dark"]) {
				setTheme(themeName);
				for (const filePath of ["run.ts", "run.py"]) {
					const highlighted = highlightCode(content, getLanguageFromPath(filePath))[0];
					expect(renderToolDiff(` 1 ${content}`, { filePath, theme }), `${themeName} ${filePath}`).toContain(
						highlighted,
					);
				}
			}
		} finally {
			setTheme("dark");
		}
	});
});
