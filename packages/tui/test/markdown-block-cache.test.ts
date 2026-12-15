import assert from "node:assert";
import { afterEach, describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Chalk } from "chalk";
import {
	clearRenderCache,
	type DefaultTextStyle,
	Markdown,
	type MarkdownOptions,
	type MarkdownTheme,
} from "../src/components/markdown.ts";
import { resetCapabilitiesCache, setCapabilities } from "../src/terminal-image.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";

const chalk = new Chalk({ level: 3 });

// Ends inside an unterminated fence, so the last prefixes stream a code block that is never closed.
const MIXED_BLOCKS = [
	"Setext title",
	"============",
	"",
	"# ATX heading with `code`, **bold** and 漢字",
	"A [link](https://example.com), <https://auto.example>, www.bare.example, e\u0301, 👨‍👩‍👧 and ＡＢＣ.",
	"Then $x^2$, ~~struck~~, *em* and a hard break  ",
	"after it.",
	"",
	"Sub heading",
	"---",
	"- item one",
	"  1. nested ordered",
	"     - deeper 한국어",
	"- [x] task item",
	"",
	"- loose a",
	"",
	"- loose b",
	"",
	"> quoted line",
	"lazy continuation",
	"> - quoted item",
	"> ```js",
	"> const q = 1;",
	"> ```",
	"",
	"| col | 中文 |",
	"|:----|----:|",
	"| 1   | 🎉  |",
	"",
	"<div>html block</div>",
	"",
	"Inline <b>tag</b> and <span>span</span>.",
	"",
	"***",
	"",
	"~~~",
	"tilde block",
	"~~~",
	"",
	"```ts",
	"const unterminated = true;",
].join("\n");

// The definition arrives after the blocks that use it, and resolves in all of them.
const REFERENCE_BLOCKS = [
	"See [the docs][docs] and [docs] in a paragraph.",
	"",
	"- a list naming [docs]",
	"",
	'[docs]: https://docs.example/path "Title"',
	"",
	"After the definition, [docs] again.",
].join("\n");

// Tags in code spans leave Marked's lexer state alone. The unclosed `<a ` keeps its link state on for the next
// paragraph, whose bare URLs then stay text.
const INLINE_TAG_BLOCKS = [
	'Code spans such as `<a href="x">` and `<code>` change nothing, nor does https://first.example.',
	"",
	'Opens <a href="x">a link without closing it',
	"",
	"Bare https://bare.example/url and www.example.com here.",
	"",
	"Raw <code>tag</code> then https://after.example.",
].join("\n");

const BLOCK_KINDS = [
	"Same paragraph text.",
	"# Heading",
	"Setext\n===",
	"- item",
	"1. one",
	"```\ncode\n```",
	"| a | b |\n|---|---|\n| 1 | 2 |",
	"> quote",
	"***",
	"<div>x</div>",
	"$$\nx\n$$",
	"    indented",
];

interface MarkdownSetup {
	readonly paddingX: number;
	readonly theme: MarkdownTheme;
	readonly style?: DefaultTextStyle;
	readonly options?: MarkdownOptions;
}

const plain: MarkdownSetup = { paddingX: 1, theme: defaultMarkdownTheme };

function create(text: string, setup: MarkdownSetup): Markdown {
	return new Markdown(text, setup.paddingX, 0, setup.theme, setup.style, setup.options);
}

function freshLines(text: string, width: number, setup: MarkdownSetup): string[] {
	clearRenderCache();
	return create(text, setup).render(width);
}

function codePointEnds(text: string): number[] {
	const ends: number[] = [];
	let end = 0;
	for (const character of text) {
		end += character.length;
		ends.push(end);
	}
	return ends;
}

function assertStreamRendersFresh(corpus: string, width: number): void {
	const ends = codePointEnds(corpus);
	const expected = ends.map((end) => freshLines(corpus.slice(0, end), width, plain));
	clearRenderCache();
	const streamed = create("", plain);
	for (const [index, end] of ends.entries()) {
		streamed.setText(corpus.slice(0, end));
		const actual = streamed.render(width);
		if (!isDeepStrictEqual(actual, expected[index])) {
			assert.deepStrictEqual(actual, expected[index], `width ${width}: ${JSON.stringify(corpus.slice(0, end))}`);
		}
	}
}

/** Documents rendered in order through one warm cache, so later ones meet blocks cached for earlier ones. */
function assertDocumentsRenderFresh(documents: readonly string[], width: number): void {
	const expected = documents.map((document) => freshLines(document, width, plain));
	clearRenderCache();
	for (const [index, document] of documents.entries()) {
		assert.deepStrictEqual(create(document, plain).render(width), expected[index], JSON.stringify(document));
	}
}

describe("Markdown block cache", () => {
	afterEach(() => {
		clearRenderCache();
		resetCapabilitiesCache();
	});

	for (const width of [20, 80, 120]) {
		it(`streams every prefix of mixed blocks at width ${width} exactly as fresh renders`, () => {
			assertStreamRendersFresh(MIXED_BLOCKS, width);
		});

		it(`streams link references and state-setting inline tags at width ${width} exactly as fresh renders`, () => {
			assertStreamRendersFresh(REFERENCE_BLOCKS, width);
			assertStreamRendersFresh(INLINE_TAG_BLOCKS, width);
		});
	}

	it("renders a block cached before another block type, definition or inline tag exactly as fresh renders", () => {
		const neighbors = BLOCK_KINDS.flatMap((first) =>
			BLOCK_KINDS.flatMap((second) => [`${first}\n${second}\n\ntail`, `${first}\n\n${second}\n\ntail`]),
		);
		assertDocumentsRenderFresh(
			[
				...neighbors,
				"Bare https://bare.example/url here.\n\ntail",
				'Code `<a href="x">` only.\n\nBare https://bare.example/url here.\n\ntail',
				'Opens <a href="x">\n\nBare https://bare.example/url here.\n\ntail',
				"See [docs] here.\n\ntail",
				"See [docs] here.\n\n[docs]: https://docs.example\n\ntail",
				"> [docs]: https://a.example\n> quoted\n\ntail",
				"[docs]: https://a.example\n\n> [docs]: https://a.example\n> quoted\n\ntail",
			],
			80,
		);
	});

	it("keys cached blocks by every parameter their lines depend on", () => {
		const document = [
			"# Heading with a [link](https://example.com)",
			"3) ordered from three, \\*escaped\\* and $x^2$",
			"",
			"```ts",
			"const code = 1;",
			"```",
			"",
			"tail",
		].join("\n");
		// Mutated in place below: the code block indent must be keyed apart from the theme's identity.
		const theme: MarkdownTheme = { ...defaultMarkdownTheme };
		const steps: ReadonlyArray<{
			readonly name: string;
			readonly width: number;
			readonly setup: MarkdownSetup;
			readonly hyperlinks?: boolean;
			readonly codeBlockIndent?: string;
		}> = [
			{ name: "base", width: 80, setup: { paddingX: 1, theme } },
			{ name: "width", width: 60, setup: { paddingX: 1, theme } },
			{ name: "paddingX", width: 80, setup: { paddingX: 2, theme } },
			{ name: "theme", width: 80, setup: { paddingX: 1, theme: { ...theme, heading: (text) => chalk.red(text) } } },
			{ name: "code block indent", width: 80, setup: { paddingX: 1, theme }, codeBlockIndent: "    " },
			{
				name: "default text style",
				width: 80,
				setup: { paddingX: 1, theme, style: { color: (text) => chalk.gray(text), italic: true } },
			},
			{
				name: "background",
				width: 80,
				setup: { paddingX: 1, theme, style: { bgColor: (text) => chalk.bgBlue(text) } },
			},
			{
				name: "ordered markers",
				width: 80,
				setup: { paddingX: 1, theme, options: { preserveOrderedListMarkers: true } },
			},
			{
				name: "backslash escapes",
				width: 80,
				setup: { paddingX: 1, theme, options: { preserveBackslashEscapes: true } },
			},
			{ name: "LaTeX off", width: 80, setup: { paddingX: 1, theme, options: { renderLatex: false } } },
			{ name: "hyperlinks", width: 80, setup: { paddingX: 1, theme }, hyperlinks: true },
		];
		const render = (step: (typeof steps)[number], fresh: boolean): string[] => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: step.hyperlinks ?? false });
			if (step.codeBlockIndent === undefined) delete theme.codeBlockIndent;
			else theme.codeBlockIndent = step.codeBlockIndent;
			if (fresh) clearRenderCache();
			return create(document, step.setup).render(step.width);
		};

		const expected = steps.map((step) => render(step, true));
		for (const [index, step] of steps.entries()) {
			if (index > 0) assert.notDeepStrictEqual(expected[index], expected[0], `${step.name} must change the lines`);
		}
		clearRenderCache();
		for (const [index, step] of steps.entries()) {
			assert.deepStrictEqual(render(step, false), expected[index], step.name);
		}
	});
});
