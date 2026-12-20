import assert from "node:assert";
import { describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { lexMarkdownTokens } from "../src/components/markdown.ts";

// No line ends in `=` or `-`, so the prefilter skips the setext rule for most prefixes of this block.
const MIXED_WITHOUT_UNDERLINES = [
	"# ATX heading with a hyphen-ated word",
	"Intro paragraph: a minus - sign, x = y math, and an arrow -> here.",
	"Second line of the same paragraph  ",
	"",
	"- item one",
	"- item two",
	"  continued line of item two",
	"  1. nested ordered",
	"  2. nested second",
	"- [ ] task item",
	"",
	"> quoted line",
	"> second quoted line with = inside it",
	"lazy continuation line",
	">",
	"> - quoted list item",
	"",
	"| col a | col b |",
	"|:------|------:|",
	"| 1     | 2     |",
	"| 漢字  | テスト |",
	"",
	"```ts",
	"const a = b - c;",
	"let x = y;",
	"```",
	"",
	"~~~",
	"tilde fenced block",
	"~~~",
	"",
	"한국어 문단입니다. 中文段落。日本語の段落です。",
	"Tabs\tinside\tthe line and a trailing tab\t",
	"",
	"$$",
	"E = mc^2",
	"$$",
	"",
	"Inline $x = 1$ and \\(y\\) math, ~~struck~~ and **bold** text.",
	"",
	"<div>html block</div>",
	"",
	"[ref]: https://example.com/path",
	"",
	"    indented code line",
].join("\n");

const SETEXT_SECTION = [
	"Setext title",
	"============",
	"",
	"Second setext title",
	"---",
	"",
	"> Quoted setext",
	"> ===",
	"",
	"- Listed setext",
	"  ---",
	"",
	"漢字の見出し",
	"======",
	"",
	"Closing paragraph.",
].join("\n");

// Each case puts its candidate line first, so no earlier line can switch the prefilter on for it.
const UNDERLINE_FIRST_CASES = [
	"Title\n=====\nBody text after the heading.",
	"Title\r\n---\r\nBody text after the heading.",
	"Title\r===\rBody text after the heading.",
	"Title\n===\t\nBody text after a tab-trailed underline.",
	"Title\n---   \nBody text after a space-trailed underline.",
	"> Quoted title\n> ===\n> quoted body",
	"- Item title\n  ---\n  item body",
	"1. Ordered title\n   ===\n   ordered body",
	"漢字のタイトル\n======\n本文です。",
	"제목입니다\r\n---\r\n본문입니다.",
	"Two line\nparagraph title\n-\nAfter",
	"a | b\n- | -\n1 | 2",
	"Paragraph\n\n---\n\nAfter a thematic break.",
	"```\nx =\n```\nText after a fence whose code line ends in an equals sign.",
	"Title\n=== trailing words\nnot an underline",
];

function assertEveryPrefixLexesAlike(corpus: string): void {
	for (let end = 0; end <= corpus.length; end++) {
		const source = corpus.slice(0, end);
		for (const collectSources of [false, true]) {
			const prefiltered = lexMarkdownTokens(source, { collectSources });
			const reference = lexMarkdownTokens(source, { collectSources, setextPrefilter: false });
			if (!isDeepStrictEqual(prefiltered, reference)) {
				assert.deepStrictEqual(
					prefiltered,
					reference,
					`prefix ${end} (collectSources: ${collectSources}): ${JSON.stringify(source)}`,
				);
			}
		}
	}
}

describe("Markdown setext-heading prefilter", () => {
	it("leaves no line of the mixed block ending in = or -", () => {
		for (const line of MIXED_WITHOUT_UNDERLINES.split("\n")) {
			assert.doesNotMatch(line.trimEnd(), /[=-]$/, JSON.stringify(line));
		}
	});

	for (const [name, separator] of [
		["LF", "\n"],
		["CRLF", "\r\n"],
		["CR", "\r"],
	] as const) {
		it(`lexes every ${name} corpus prefix exactly as the unfiltered lexer`, () => {
			assertEveryPrefixLexesAlike(`${MIXED_WITHOUT_UNDERLINES}\n\n${SETEXT_SECTION}`.replaceAll("\n", separator));
		});
	}

	it("lexes every prefix of underline-first sources exactly as the unfiltered lexer", () => {
		for (const corpus of UNDERLINE_FIRST_CASES) assertEveryPrefixLexesAlike(corpus);
	});
});
