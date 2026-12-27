import assert from "node:assert";
import { afterEach, describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Chalk } from "chalk";
import { boundedCacheTotals } from "../src/bounded-cache.ts";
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

// Fences a stream grows at the top level, in list items and blockquotes (a list in one too), after fences it closed.
const CODE_BLOCKS = [
	"Intro with 한국어 and a [link](https://example.com).",
	"",
	"```ts",
	"const done = 1; // 漢字",
	"```",
	"",
	"- step one",
	"- step two:",
	"",
	"  ```js",
	"  const nested = 2;",
	"  ```",
	"",
	"> ```py",
	"> quoted = 3",
	"> ```",
	"",
	"> - quoted step",
	">",
	">   ```sh",
	">   ls -la",
	">   ```",
	"",
	"| col | 中文 |",
	"|-----|------|",
	"| a   | b    |",
	"",
	"```bash",
	"echo unterminated",
].join("\n");

// One paragraph of soft-broken lines that a stream grows: bold, emphasis, strikethrough and a link run across line
// breaks, so each line wraps after the codes still active before it; a long word breaks and a hard break ends it.
const LONG_PARAGRAPH = [
	"stream line 0 lorem ipsum lorem ipsum 한글 漢字 日本語 **bold that",
	"runs on** and *emphasis across",
	"two lines* with `code` and ~~struck",
	"text~~ then a [link that",
	"wraps](https://example.com/a/very/long/path/that/breaks) and 👨‍👩‍👧 ＡＢＣ.",
	`${"unbroken".repeat(16)} and more.`,
	...Array.from({ length: 6 }, (_, n) => `stream line ${n + 1} ${"lorem ipsum ".repeat(4)}한글 漢字 日本語`),
	"hard break here  ",
	"after the break.",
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
// Highlighted lines differ from the plain code style and name their language, so a wrong or stale highlight shows.
const highlighted: MarkdownSetup = {
	paddingX: 1,
	theme: {
		...defaultMarkdownTheme,
		highlightCode: (code, lang) => code.split("\n").map((line) => chalk.magenta(`${lang ?? "-"}: ${line}`)),
	},
};
// Every line gets the background when it is finished, highlighted code included.
const onBackground: MarkdownSetup = {
	paddingX: 2,
	theme: highlighted.theme,
	style: { color: (text) => chalk.white(text), bgColor: (text) => chalk.bgBlue(text) },
};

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

/**
 * Sets every code-point prefix of `corpus` on one warm component, as stream states when `streaming` holds, then
 * renders the whole corpus as the settled message in that component and in a new one. Each render must equal a fresh
 * one with every cache cleared.
 */
function assertStreamRendersFresh(corpus: string, width: number, setup = plain, streaming = false): void {
	const ends = codePointEnds(corpus);
	const expected = ends.map((end) => freshLines(corpus.slice(0, end), width, setup));
	clearRenderCache();
	const streamed = create("", setup);
	for (const [index, end] of ends.entries()) {
		streamed.setText(corpus.slice(0, end), streaming);
		const actual = streamed.render(width);
		if (!isDeepStrictEqual(actual, expected[index])) {
			assert.deepStrictEqual(actual, expected[index], `width ${width}: ${JSON.stringify(corpus.slice(0, end))}`);
		}
	}
	streamed.setText(corpus);
	assert.deepStrictEqual(
		streamed.render(width),
		expected.at(-1),
		`settled in the streamed component at width ${width}`,
	);
	assert.deepStrictEqual(create(corpus, setup).render(width), expected.at(-1), `settled at width ${width}`);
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

		it(`renders highlighted stream states and their settled message at width ${width} exactly as fresh renders`, () => {
			// The definition turns the block cache off, so closed fences are reused through the highlight cache alone.
			const uncachedBlocks = `[docs]: https://docs.example\n\nSee [docs].\n\n${CODE_BLOCKS}`;
			for (const corpus of [MIXED_BLOCKS, REFERENCE_BLOCKS, INLINE_TAG_BLOCKS, CODE_BLOCKS, uncachedBlocks]) {
				assertStreamRendersFresh(corpus, width, highlighted, true);
			}
		});

		it(`streams a growing paragraph, list and fence, on a background and with hyperlinks, at width ${width} exactly as fresh renders`, () => {
			assertStreamRendersFresh(LONG_PARAGRAPH, width, plain, true);
			for (const corpus of [LONG_PARAGRAPH, MIXED_BLOCKS, CODE_BLOCKS]) {
				assertStreamRendersFresh(corpus, width, onBackground, true);
			}
			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			assertStreamRendersFresh(LONG_PARAGRAPH, width, plain, true);
		});
	}

	it("reuses the growing block's finished lines only under the width, background and theme they were finished with", () => {
		// A theme switch keeps the background function and changes its color; the app then invalidates every component.
		let themeBackground = (text: string) => chalk.bgBlue(text);
		const themed = (text: string) => themeBackground(text);
		const backgrounds = [themed, (text: string) => chalk.bgRed(text), (text: string) => chalk.bgGreen(text)];
		// Each corpus stays one block, so the block cache (which keys the style object by its identity) takes no part.
		const fence = [
			"```ts",
			...Array.from({ length: 12 }, (_, n) => `const v${n} = "漢字 ${n}"; // ${"note ".repeat(n)}`),
		];
		for (const corpus of [LONG_PARAGRAPH, fence.join("\n")]) {
			const style: DefaultTextStyle = { bgColor: themed };
			const setup: MarkdownSetup = { paddingX: 1, theme: highlighted.theme, style };
			const streamed = create("", setup);
			for (const [index, end] of codePointEnds(corpus).entries()) {
				// Five stream states per width, so most renders follow one at the same width.
				const width = [20, 80, 120][Math.floor(index / 5) % 3] ?? 80;
				if (index % 7 === 3) style.bgColor = backgrounds[Math.floor(index / 7) % backgrounds.length];
				if (index % 11 === 5) {
					themeBackground = index % 2 === 1 ? (text) => chalk.bgYellow(text) : (text) => chalk.bgBlue(text);
					streamed.invalidate();
				}
				const text = corpus.slice(0, end);
				streamed.setText(text, true);
				const actual = streamed.render(width);
				const expected = freshLines(text, width, setup);
				if (!isDeepStrictEqual(actual, expected)) {
					assert.deepStrictEqual(actual, expected, `width ${width}: ${JSON.stringify(text)}`);
				}
			}
			streamed.setText(corpus);
			assert.deepStrictEqual(streamed.render(80), freshLines(corpus, 80, setup), "settled");
		}
	});

	it("keeps stream states out of the whole-message and growing-fence caches and stores the settled message", () => {
		const entries = (): number[] => {
			const rows = boundedCacheTotals();
			return ["markdown.render", "markdown.parse", "markdown.content-key", "markdown.highlight"].map(
				(name) => rows.find((row) => row.name === name)?.entries ?? -1,
			);
		};
		clearRenderCache();
		const streamed = create("", highlighted);
		for (const end of codePointEnds(CODE_BLOCKS)) {
			// Trimmed as the assistant message trims its text, so a stream state never ends in blank space.
			streamed.setText(CODE_BLOCKS.slice(0, end).trim(), true);
			streamed.render(80);
		}
		// Each fence the stream closed is highlighted once; the unterminated one it still grows is never stored.
		assert.deepStrictEqual(entries(), [0, 0, 0, 4]);
		const blockRow = boundedCacheTotals().find((row) => row.name === "markdown.block");
		assert.ok((blockRow?.entries ?? 0) > 0, "finished blocks of stream states still use the block cache");

		create(CODE_BLOCKS, highlighted).render(80);
		assert.deepStrictEqual(entries(), [1, 1, 1, 5]);
	});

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
