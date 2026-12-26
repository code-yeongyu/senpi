import { Box, type Component, Spacer, Text, type TUI } from "@earendil-works/pi-tui";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { renderPatchLine } from "../../src/core/extensions/builtin/gpt-apply-patch/preview-format.ts";
import { renderStreamingPatchCall } from "../../src/core/extensions/builtin/gpt-apply-patch/streaming-render.ts";
import { createApplyPatchTool } from "../../src/core/extensions/builtin/gpt-apply-patch/tool.ts";
import type {
	ApplyPatchRenderState,
	ApplyPatchTheme,
} from "../../src/core/extensions/builtin/gpt-apply-patch/types.ts";
import type { ToolRenderContext } from "../../src/core/extensions/types.ts";
import { writeRenderers } from "../../src/core/tools/renderers/write.ts";
import { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import { getThemeByName, initTheme, setTheme, theme } from "../../src/modes/interactive/theme/theme.ts";

// Streaming apply_patch and write cards keep what a delta leaves unchanged. After every delta, resize, toggle, theme
// switch or restart of the stream, a card must render what a card built fresh in that state renders.

const ui = { requestRender: () => {} } as TUI;
const applyPatchTool = createApplyPatchTool();
const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"];

function longLine(index: number): string {
	const length = 150 + ((index * 37) % 101);
	let line = `export const line${index} = "`;
	for (let word = index; line.length < length - 2; word += 3) line += `${WORDS[word % WORDS.length]} `;
	return `${line.slice(0, length - 2)}";`;
}

function lines(count: number, line: (index: number) => string): string[] {
	return Array.from({ length: count }, (_, index) => line(index));
}

function patch(...hunks: string[][]): string {
	return ["*** Begin Patch", ...hunks.flat(), "*** End Patch", ""].join("\n");
}

const MULTI_FILE = patch(
	["*** Add File: src/added.ts", ...lines(20, (i) => `+export const added${i} = ${i};`)],
	["*** Update File: src/updated.ts", "@@ export function update()", " const kept = 1;", "-const before = 2;"],
	["+const after = 2;", "@@", ...lines(16, (i) => `+\tconst inserted${i} = ${i};`)],
	[
		"*** Delete File: src/deleted.ts",
		"*** Update File: src/moved.ts",
		"*** Move to: src/renamed.ts",
		"@@",
		"-old",
		"+new",
	],
	["*** Add File: docs/notes.txt", ...lines(15, (i) => `+${longLine(i)}`)],
);

type Stream = {
	readonly name: string;
	readonly tool: "apply_patch" | "write";
	readonly args: (text: string) => unknown;
	/** A second text restarts the stream halfway through the first. */
	readonly texts: readonly [string] | readonly [string, string];
};

const patchArgs = (input: string) => ({ input });
const STREAMS: readonly Stream[] = [
	{
		name: "long added lines",
		tool: "apply_patch",
		args: patchArgs,
		texts: [patch(["*** Add File: a.ts", ...lines(40, (i) => `+${longLine(i)}`)])],
	},
	{ name: "several files", tool: "apply_patch", args: patchArgs, texts: [MULTI_FILE] },
	{
		name: "a restarted patch",
		tool: "apply_patch",
		args: patchArgs,
		texts: [MULTI_FILE, patch(["*** Add File: b.ts", ...lines(25, (i) => `+const b${i} = ${i};`)])],
	},
	{
		name: "long lines",
		tool: "write",
		args: (content) => ({ path: "src/long.ts", content }),
		texts: [lines(60, longLine).join("\n")],
	},
	{
		name: "plain text",
		tool: "write",
		args: (content) => ({ path: "notes.txt", content }),
		texts: [lines(30, longLine).join("\n")],
	},
	{
		name: "CRLF, tabs and trailing blank lines",
		tool: "write",
		args: (content) => ({ path: "src/crlf.ts", content }),
		texts: [`${lines(55, (i) => `\tconst value${i} = "${WORDS[i % WORDS.length]}";`).join("\r\n")}\r\n\r\n\n\n`],
	},
	{
		name: "a restarted file",
		tool: "write",
		args: (content) => ({ path: "src/restart.ts", content }),
		texts: [lines(30, longLine).join("\n"), lines(40, (i) => `const restarted${i} = ${i};`).join("\n")],
	},
];

const SCHEDULE = [
	[0.2, "expand"],
	[0.3, "narrow"],
	[0.45, "light"],
	[0.55, "invalidate"],
	[0.6, "wide"],
	[0.7, "dark"],
	[0.8, "collapse"],
] as const;
type View = { expanded: boolean; width: number };

function deltas(text: string): string[] {
	const prefixes: string[] = [];
	for (let end = 37; end < text.length; end += 37) prefixes.push(text.slice(0, end));
	return [...prefixes, text];
}

function streamArgs(stream: Stream): unknown[] {
	const [first, second] = stream.texts;
	if (second === undefined) return deltas(first).map(stream.args);
	const head = deltas(first);
	return [...head.slice(0, Math.ceil(head.length / 2)), ...deltas(second)].map(stream.args);
}

function applyEvent(event: (typeof SCHEDULE)[number][1], card: ToolExecutionComponent, view: View): void {
	switch (event) {
		case "expand":
		case "collapse":
			view.expanded = event === "expand";
			card.setExpanded(view.expanded);
			return;
		case "narrow":
		case "wide":
			view.width = event === "narrow" ? 40 : 120;
			return;
		case "light":
		case "dark":
			setTheme(event);
			card.invalidate();
			return;
		case "invalidate":
			card.invalidate();
			return;
	}
}

function newCard(stream: Stream, id: string, args: unknown): ToolExecutionComponent {
	const definition = stream.tool === "apply_patch" ? applyPatchTool : undefined;
	return new ToolExecutionComponent(stream.tool, id, args, {}, definition, ui, "/tmp/project");
}

const marked = (mark: string): ApplyPatchTheme => ({
	fg: (_color, text) => `${mark}${text}`,
	bg: (_color, text) => text,
	bold: (text) => text,
	inverse: (text) => text,
});

/** The reference: the box with every body line in one text, which carries styles from line to line. */
function oneTextBox(body: readonly string[]): string[] {
	const box = new Box(1, 1, (text: string) => theme.bg("toolPendingBg", text));
	box.addChild(new Text(theme.fg("toolTitle", theme.bold("Applying patch")), 0, 0));
	box.addChild(new Spacer(1));
	box.addChild(new Text(body.map((line) => renderPatchLine(line, theme)).join("\n"), 0, 0));
	return box.render(60);
}

function writeContext(lastComponent: Component | undefined): ToolRenderContext<Record<string, unknown>, unknown> {
	return {
		args: undefined,
		toolCallId: "write-theme",
		invalidate: () => {},
		lastComponent,
		state: {},
		cwd: "/tmp/project",
		executionStarted: false,
		argsComplete: false,
		isPartial: true,
		expanded: true,
		showImages: false,
		imageProtocol: null,
		isError: false,
		hasResult: false,
		spinnerFrame: 0,
	};
}

describe("streaming tool cards", () => {
	beforeAll(() => {
		initTheme("dark");
	});
	afterAll(() => {
		setTheme("dark");
	});

	for (const stream of STREAMS) {
		test(`${stream.tool} card streaming ${stream.name} renders like a fresh card after every delta`, () => {
			const steps = streamArgs(stream);
			const card = newCard(stream, "streamed", steps[0]);
			const view: View = { expanded: false, width: 80 };
			try {
				steps.forEach((args, index) => {
					card.updateArgs(args);
					for (const [share, event] of SCHEDULE) {
						if (index === Math.floor(steps.length * share)) applyEvent(event, card, view);
					}
					const fresh = newCard(stream, "fresh", args);
					fresh.setExpanded(view.expanded);
					try {
						expect(card.render(view.width), `delta ${index} at width ${view.width}`).toEqual(
							fresh.render(view.width),
						);
					} finally {
						fresh.dispose();
					}
				});
			} finally {
				card.dispose();
				setTheme("dark");
			}
		});
	}

	for (const [name, code] of [
		["plain lines", ""],
		["an unclosed escape code", "\x1b[1m"],
	] as const) {
		test(`a finished hunk with ${name} leaves the lines after it as one body text would`, () => {
			const state: ApplyPatchRenderState = {};
			let box: Component | undefined;
			const input = patch(
				["*** Add File: a.ts", `+const loud = '${code}loud';`, "+const quiet = 1;"],
				["*** Add File: b.ts", "+one", "+two"],
			);
			for (const prefix of deltas(input)) box = renderStreamingPatchCall({ input: prefix }, theme, state, box);
			expect(box?.render(60)).toEqual(
				oneTextBox([
					"• Added a.ts (+2 -0)",
					`  + const loud = '${code}loud';`,
					"  + const quiet = 1;",
					"• Added b.ts (+2 -0)",
					"  + one",
					"  + two",
				]),
			);
		});
	}

	test("a streaming patch box styled by another theme object is built again", () => {
		const state: ApplyPatchRenderState = {};
		const first = renderStreamingPatchCall({ input: MULTI_FILE.slice(0, 400) }, marked("‹a›"), state, undefined);
		const second = renderStreamingPatchCall({ input: MULTI_FILE }, marked("‹b›"), state, first);
		const rendered = second?.render(80).join("\n") ?? "";
		expect(rendered).toContain("‹b›");
		expect(rendered).not.toContain("‹a›");
	});

	test("streamed write lines styled by another theme are styled again", () => {
		const light = getThemeByName("light");
		const dark = getThemeByName("dark");
		if (!light || !dark) throw new Error("missing built-in themes");
		const content = lines(12, longLine).join("\n");
		const renderCall = writeRenderers.renderCall;
		if (!renderCall) throw new Error("write has no call renderer");
		const styledLight = renderCall(
			{ path: "notes.txt", content: content.slice(0, 900) },
			light,
			writeContext(undefined),
		);
		const kept = renderCall({ path: "notes.txt", content }, dark, writeContext(styledLight));
		const fresh = renderCall({ path: "notes.txt", content }, dark, writeContext(undefined));
		expect(kept.render(80)).toEqual(fresh.render(80));
	});
});
