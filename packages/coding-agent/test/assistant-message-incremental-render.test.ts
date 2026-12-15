import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	boundedCacheTotals,
	clearRenderCache,
	type Component,
	Container,
	Markdown,
	ScrollView,
	TuiAltScreen,
} from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, test } from "vitest";
import { FrameTerminal } from "../../tui/test/frame-terminal.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { createMermaidMarkdownTransformer } from "../src/modes/interactive/components/mermaid.ts";
import { createMessagePathLinkTransformer } from "../src/modes/interactive/components/message-path-links.ts";
import { ProgressiveTranscriptContainer } from "../src/modes/interactive/components/progressive-transcript-container.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

type RenderConfiguration = {
	readonly expanded?: boolean;
	readonly hideThinkingBlock?: boolean;
	readonly outputPad?: number;
};

type RenderParityCase = {
	readonly configuration?: RenderConfiguration;
	readonly finalMessage: AssistantMessage;
	readonly initialMessage: AssistantMessage;
	readonly name: string;
	readonly width?: number;
};

function createAssistantMessage(
	content: AssistantMessage["content"],
	overrides: Partial<Pick<AssistantMessage, "diagnostics" | "errorMessage" | "stopReason">> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: overrides.stopReason ?? "stop",
		diagnostics: overrides.diagnostics,
		errorMessage: overrides.errorMessage,
		timestamp: 0,
	};
}

function createComponent(
	message: AssistantMessage,
	configuration: RenderConfiguration = {},
): AssistantMessageComponent {
	const component = new AssistantMessageComponent(message, configuration.hideThinkingBlock ?? false);
	if (configuration.expanded !== undefined) {
		component.setExpanded(configuration.expanded);
	}
	if (configuration.outputPad !== undefined) {
		component.setOutputPad(configuration.outputPad);
	}
	return component;
}

function getContentChildren(component: AssistantMessageComponent): readonly Component[] {
	const contentContainer = component.children[0];
	if (!(contentContainer instanceof Container)) {
		throw new TypeError("Assistant message content child must be a Container");
	}
	return contentContainer.children;
}

function getRequiredChild(component: AssistantMessageComponent, index: number): Component {
	const child = getContentChildren(component)[index];
	if (!child) {
		throw new RangeError(`Missing assistant content child at index ${index}`);
	}
	return child;
}

function getRequiredMarkdown(component: AssistantMessageComponent, index: number): Markdown {
	const markdownChildren = getContentChildren(component).filter(
		(child): child is Markdown => child instanceof Markdown,
	);
	const child = markdownChildren[index];
	if (!child) {
		throw new RangeError(`Missing assistant Markdown child at index ${index}`);
	}
	return child;
}

const renderParityCases: readonly RenderParityCase[] = [
	{
		name: "text-only streaming",
		initialMessage: createAssistantMessage([{ type: "text", text: "draft" }]),
		finalMessage: createAssistantMessage([{ type: "text", text: "final **answer**" }]),
	},
	{
		name: "visible adjacent thinking and text",
		initialMessage: createAssistantMessage([
			{ type: "thinking", thinking: "first thought" },
			{ type: "text", text: "partial" },
		]),
		finalMessage: createAssistantMessage([
			{ type: "thinking", thinking: "first thought" },
			{ type: "thinking", thinking: "second thought" },
			{ type: "text", text: "complete" },
		]),
	},
	{
		name: "collapsed provider-native content",
		initialMessage: createAssistantMessage([
			{ type: "providerNative", subtype: "status", raw: { status: "running" } },
		]),
		finalMessage: createAssistantMessage([
			{ type: "providerNative", subtype: "status", raw: { status: "complete", result: "ready" } },
		]),
	},
	{
		name: "expanded provider-native content",
		configuration: { expanded: true },
		initialMessage: createAssistantMessage([
			{ type: "providerNative", subtype: "status", raw: { status: "running" } },
		]),
		finalMessage: createAssistantMessage([
			{ type: "providerNative", subtype: "status", raw: { status: "complete", result: "ready" } },
		]),
		width: 120,
	},
	{
		name: "length stop tail",
		initialMessage: createAssistantMessage([{ type: "text", text: "partial" }]),
		finalMessage: createAssistantMessage([{ type: "text", text: "partial" }], { stopReason: "length" }),
	},
	{
		name: "aborted stop tail",
		initialMessage: createAssistantMessage([{ type: "text", text: "partial" }]),
		finalMessage: createAssistantMessage([{ type: "text", text: "partial" }], {
			stopReason: "aborted",
			errorMessage: "Request was aborted",
		}),
	},
	{
		name: "error stop tail",
		initialMessage: createAssistantMessage([{ type: "text", text: "partial" }]),
		finalMessage: createAssistantMessage([{ type: "text", text: "partial" }], {
			stopReason: "error",
			errorMessage: "network disconnected",
		}),
	},
	{
		name: "hidden adjacent thinking with custom output padding",
		configuration: { hideThinkingBlock: true, outputPad: 2 },
		initialMessage: createAssistantMessage([{ type: "thinking", thinking: "first thought" }]),
		finalMessage: createAssistantMessage([
			{ type: "thinking", thinking: "first thought" },
			{ type: "thinking", thinking: "second thought" },
			{ type: "text", text: "answer" },
		]),
	},
];

type InPlaceEditCase = {
	readonly initialMessage: () => AssistantMessage;
	readonly name: string;
	/** Edits the message object the component drew, as the record renderer edits its active message. */
	readonly edit: (message: AssistantMessage) => void;
};

function firstText(message: AssistantMessage): { type: "text"; text: string } {
	const block = message.content[0];
	if (block?.type !== "text") throw new TypeError("Expected a text block first");
	return block;
}

const inPlaceEditCases: readonly InPlaceEditCase[] = [
	{
		name: "its text grown",
		initialMessage: () => createAssistantMessage([{ type: "text", text: "partial 한글" }], { stopReason: "pending" }),
		edit: (message) => {
			firstText(message).text += " 👍🏽 answer";
		},
	},
	{
		name: "a block pushed",
		initialMessage: () => createAssistantMessage([{ type: "text", text: "partial" }], { stopReason: "pending" }),
		edit: (message) => {
			message.content.push({ type: "thinking", thinking: "漢字 plan" });
		},
	},
	{
		name: "an error stop",
		initialMessage: () => createAssistantMessage([{ type: "text", text: "partial" }], { stopReason: "pending" }),
		edit: (message) => {
			message.stopReason = "error";
			message.errorMessage = "network disconnected";
		},
	},
	{
		name: "its text grown beside a tool call",
		initialMessage: () =>
			createAssistantMessage(
				[
					{ type: "text", text: "reading" },
					{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
				],
				{ stopReason: "pending" },
			),
		edit: (message) => {
			firstText(message).text += " the file";
		},
	},
];

type ChangedDeltaCase = {
	readonly configuration?: RenderConfiguration;
	readonly initialMessage: () => AssistantMessage;
	readonly name: string;
	/** Builds the next message object, first editing shared blocks in place where a streaming provider does. */
	readonly nextMessage: (rendered: AssistantMessage) => AssistantMessage;
};

const changedDeltaCases: readonly ChangedDeltaCase[] = [
	{
		name: "a longer text slice",
		initialMessage: () => createAssistantMessage([{ type: "text", text: "partial" }], { stopReason: "pending" }),
		nextMessage: () => createAssistantMessage([{ type: "text", text: "partial answer" }], { stopReason: "pending" }),
	},
	{
		name: "a shared text block grown in place",
		initialMessage: () => createAssistantMessage([{ type: "text", text: "partial" }], { stopReason: "pending" }),
		nextMessage: (rendered) => {
			const block = rendered.content[0];
			if (block?.type !== "text") throw new TypeError("Expected a text block");
			block.text += " answer";
			return { ...rendered };
		},
	},
	{
		name: "a shared hidden thinking block stamped done in place",
		configuration: { hideThinkingBlock: true },
		initialMessage: () =>
			createAssistantMessage([{ type: "thinking", thinking: "plan", startedAt: 1_000 }], { stopReason: "pending" }),
		nextMessage: (rendered) => {
			const block = rendered.content[0];
			if (block?.type !== "thinking") throw new TypeError("Expected a thinking block");
			block.endedAt = 4_000;
			return { ...rendered };
		},
	},
	{
		name: "a stop at the output token limit",
		initialMessage: () => createAssistantMessage([{ type: "text", text: "partial" }], { stopReason: "pending" }),
		nextMessage: (rendered) => ({ ...rendered, stopReason: "length" }),
	},
	{
		name: "a new error message",
		initialMessage: () =>
			createAssistantMessage([{ type: "text", text: "partial" }], {
				stopReason: "error",
				errorMessage: "custom failure alpha",
			}),
		nextMessage: (rendered) => ({ ...rendered, errorMessage: "custom failure beta" }),
	},
	{
		name: "an abort handed to compaction",
		initialMessage: () =>
			createAssistantMessage([{ type: "text", text: "partial" }], {
				stopReason: "aborted",
				errorMessage: "Request was aborted",
			}),
		nextMessage: (rendered) => ({ ...rendered, abortSource: "compaction" }),
	},
	{
		name: "fallback diagnostics on a new message object",
		initialMessage: () =>
			createAssistantMessage([], {
				stopReason: "error",
				errorMessage: "Server-side fallback (claude-fable-5 -> claude-opus-5) aborted by client policy",
			}),
		nextMessage: (rendered) => ({ ...rendered, diagnostics: [{ type: "server_fallback_aborted", timestamp: 0 }] }),
	},
];

describe("AssistantMessageComponent incremental rendering", () => {
	beforeEach(() => {
		initTheme("dark");
	});

	test("copies source Markdown through assistant and progressive transcript cache hits", async () => {
		const terminal = new FrameTerminal(60, 8);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		const component = createComponent(createAssistantMessage([{ type: "text", text: "A **bold** answer" }]));
		const transcript = new ProgressiveTranscriptContainer({
			tailBudget: 10,
			warmChunkSize: 10,
			requestRender: () => tui.requestRender(),
		});
		transcript.addChild(component);
		component.render(60);
		transcript.render(60);
		tui.setLayoutRoot(new ScrollView(transcript));
		try {
			await terminal.frame(() => tui.start());
			await terminal.frame(() => {
				terminal.sendInput("\x1b[<0;2;2M");
				terminal.sendInput("\x1b[<32;14;2M");
				terminal.sendInput("\x1b[<0;14;2m");
			});
			expect(copied).toEqual(["A **bold** answer"]);
		} finally {
			tui.stop();
			transcript.dispose();
		}
	});

	// senpi#5695: exercise the actual builtin order used by InteractiveMode.
	test.each(
		["---", "***", "___"].flatMap((rule) =>
			["\r\n", "\n"].flatMap((separator) => [
				{ rule, separator, selection: "whole", from: [2, 4], to: [81, 4], expected: rule },
				{ rule, separator, selection: "partial", from: [5, 4], to: [9, 4], expected: rule },
				{
					rule,
					separator,
					selection: "across",
					from: [2, 2],
					to: [6, 6],
					expected: `Before${separator}${separator}${rule}${separator}${separator}After`,
				},
			]),
		),
	)("copies $selection rule $rule with default builtins and separator $separator", async (fixture) => {
		const source =
			`Before\n\n${fixture.rule}\n\nAfter\n\n**Bold** and *italic*.\n\nPlain text control: alpha beta gamma.\n\nUnselected`.replaceAll(
				"\n",
				fixture.separator,
			);
		const terminal = new FrameTerminal(82, 20);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		const message = createAssistantMessage([{ type: "text", text: source }]);
		const component = new AssistantMessageComponent(message, false, undefined, "Thinking...", 1, [
			createMermaidMarkdownTransformer({ getMode: () => "streaming" }),
			createMessagePathLinkTransformer(() => process.cwd()),
		]);
		// A no-op builtin must also preserve the exact existing display bytes.
		expect(component.render(82)).toEqual(new AssistantMessageComponent(message).render(82));
		tui.addChild(component);
		try {
			await terminal.frame(() => tui.start());
			expect(terminal.getViewport()[3]?.trim()).toBe("─".repeat(80));
			await terminal.frame(() => {
				terminal.sendInput(`\x1b[<0;${fixture.from[0]};${fixture.from[1]}M`);
				terminal.sendInput(`\x1b[<32;${fixture.to[0]};${fixture.to[1]}M`);
				terminal.sendInput(`\x1b[<0;${fixture.to[0]};${fixture.to[1]}m`);
			});
			expect(copied).toEqual([fixture.expected]);
		} finally {
			tui.stop();
		}
	});

	for (const parityCase of renderParityCases) {
		test(`#given ${parityCase.name} #when content updates incrementally #then raw output matches a fresh final render`, () => {
			const incremental = createComponent(parityCase.initialMessage, parityCase.configuration);
			incremental.updateContent(parityCase.finalMessage);
			const fresh = createComponent(parityCase.finalMessage, parityCase.configuration);
			const width = parityCase.width ?? 80;

			expect(incremental.render(width)).toEqual(fresh.render(width));
		});
	}

	test("#given an unchanged leading block #when tail Markdown grows #then preserves the leading child identity", () => {
		const component = createComponent(
			createAssistantMessage([
				{ type: "text", text: "prefix" },
				{ type: "text", text: "tail" },
			]),
		);
		const leadingMarkdown = getRequiredMarkdown(component, 0);

		component.updateContent(
			createAssistantMessage([
				{ type: "text", text: "prefix" },
				{ type: "text", text: "tail grows" },
			]),
		);

		expect(getRequiredMarkdown(component, 0)).toBe(leadingMarkdown);
	});

	test("#given a streaming Markdown block #when its text grows #then preserves identity and updates output", () => {
		const component = createComponent(createAssistantMessage([{ type: "text", text: "draft" }]));
		const markdown = getRequiredMarkdown(component, 0);
		const before = component.render(80);

		component.updateContent(createAssistantMessage([{ type: "text", text: "complete answer" }]));
		const after = component.render(80);

		expect(getRequiredMarkdown(component, 0)).toBe(markdown);
		expect(after).not.toEqual(before);
		expect(after.join("\n")).toContain("complete answer");
		expect(after.join("\n")).not.toContain("draft");
	});

	test("#given a Markdown block growing in place #when the message settles #then only settled text enters the shared caches", () => {
		const wholeMessageEntries = (): number[] => {
			const rows = boundedCacheTotals();
			return ["markdown.render", "markdown.parse", "markdown.content-key"].map(
				(name) => rows.find((row) => row.name === name)?.entries ?? -1,
			);
		};
		clearRenderCache();
		const component = createComponent(createAssistantMessage([{ type: "text", text: "draft" }]));
		component.render(80);
		const drafted = wholeMessageEntries();
		// Reveal steps keep `isStreaming` as it was and set a longer text on the same child.
		for (const text of ["draft answer", "draft answer with **more**", "draft answer with **more** words 한글"]) {
			component.updateContent(createAssistantMessage([{ type: "text", text }]));
			component.render(80);
		}
		expect(wholeMessageEntries()).toEqual(drafted);

		// Message end passes `isStreaming`, which rebuilds the children: they render and store the settled text.
		const settled = createAssistantMessage([{ type: "text", text: "draft answer with **more** words 한글" }]);
		component.updateContent(settled, true);
		expect(component.render(80)).toEqual(createComponent(settled).render(80));
		expect(wholeMessageEntries()).toEqual(drafted.map((entries) => entries + 1));
	});

	test("#given a stable prefix #when kind and list shape diverge #then rebuilds only the suffix", () => {
		const component = createComponent(
			createAssistantMessage([
				{ type: "text", text: "prefix" },
				{ type: "text", text: "tail" },
			]),
		);
		const initialSpacer = getRequiredChild(component, 0);
		const initialPrefix = getRequiredChild(component, 1);
		const initialTail = getRequiredChild(component, 2);
		const initialLength = getContentChildren(component).length;

		component.updateContent(
			createAssistantMessage([
				{ type: "text", text: "prefix" },
				{ type: "thinking", thinking: "new reasoning" },
				{ type: "text", text: "tail" },
			]),
		);

		expect(getRequiredChild(component, 0)).toBe(initialSpacer);
		expect(getRequiredChild(component, 1)).toBe(initialPrefix);
		expect(getRequiredChild(component, 2)).not.toBe(initialTail);
		expect(getContentChildren(component).length).toBeGreaterThan(initialLength);
	});

	test("#given a diagnosed server fallback abort #when rendered #then leaves the notice to the fallback widget", () => {
		const component = createComponent(
			createAssistantMessage([], {
				stopReason: "error",
				errorMessage: "Server-side fallback (claude-fable-5 -> claude-opus-5) aborted by client policy",
				diagnostics: [
					{
						type: "server_fallback_aborted",
						timestamp: 0,
						details: { from: "claude-fable-5", to: "claude-opus-5" },
					},
				],
			}),
		);

		expect(component.render(100).join("\n")).not.toContain("Error: Server-side fallback");
	});

	test("#given diagnostics added to the active message #when rerendered #then removes the stale fallback error", () => {
		const message = createAssistantMessage([], {
			stopReason: "error",
			errorMessage: "Server-side fallback (claude-fable-5 -> claude-opus-5) aborted by client policy",
		});
		const component = createComponent(message);
		expect(component.render(100).join("\n")).toContain("Error: Server-side fallback");

		message.diagnostics = [{ type: "server_fallback_aborted", timestamp: 0 }];
		component.updateContent(message);

		expect(component.render(100).join("\n")).not.toContain("Error: Server-side fallback");
	});

	test("#given a new message object repeating every rendered value #when updated #then keeps the built render", () => {
		const component = createComponent(
			createAssistantMessage([{ type: "text", text: "partial" }], { stopReason: "pending" }),
		);
		const before = component.render(80);
		const revision = component.getRenderRevision();
		const repeated = createAssistantMessage([{ type: "text", text: "partial" }], { stopReason: "pending" });
		repeated.usage = { ...repeated.usage, output: 12, totalTokens: 12 };

		component.updateContent(repeated);

		expect(component.getRenderRevision()).toBe(revision);
		expect(component.render(80)).toEqual(before);
	});

	for (const editCase of inPlaceEditCases) {
		test(`#given the same message object with ${editCase.name} #when updated again #then rebuilds to the fresh render`, () => {
			const message = editCase.initialMessage();
			const component = createComponent(message);
			const before = component.render(80);

			editCase.edit(message);
			component.updateContent(message);
			const after = component.render(80);

			expect(after).not.toEqual(before);
			expect(after).toEqual(createComponent(structuredClone(message)).render(80));
		});
	}

	test.each([
		["a text-only message", [{ type: "text", text: "partial" }]],
		[
			"a message with a tool call",
			[
				{ type: "text", text: "partial" },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
			],
		],
	] satisfies [string, AssistantMessage["content"]][])(
		"#given %s edited in place only where nothing renders #when the same object updates again #then keeps the built render",
		(_name, content) => {
			const message = createAssistantMessage(content, { stopReason: "pending" });
			const component = createComponent(message);
			const before = component.render(80);
			const revision = component.getRenderRevision();

			message.timestamp = 42;
			message.responseId = "resp-2";
			message.usage = { ...message.usage, output: 7, totalTokens: 7 };
			component.updateContent(message);

			expect(component.getRenderRevision()).toBe(revision);
			expect(component.render(80)).toEqual(before);
		},
	);

	test("#given a drawn message #when drawn again at the same width #then returns its cached lines, marked once", () => {
		const component = createComponent(createAssistantMessage([{ type: "text", text: "answer" }]));

		const first = component.render(80);
		const second = component.render(80);

		expect(second).toBe(first);
		expect(second[0]?.split("\x1b]133;A\x07")).toHaveLength(2);
	});

	for (const deltaCase of changedDeltaCases) {
		test(`#given ${deltaCase.name} #when updated #then rebuilds to the fresh render`, () => {
			const rendered = deltaCase.initialMessage();
			const component = createComponent(rendered, deltaCase.configuration);
			const before = component.render(80);

			const next = deltaCase.nextMessage(rendered);
			component.updateContent(next);
			const after = component.render(80);

			expect(after).not.toEqual(before);
			expect(after).toEqual(createComponent(next, deltaCase.configuration).render(80));
		});
	}
});
