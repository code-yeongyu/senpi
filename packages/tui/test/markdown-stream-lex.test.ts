import assert from "node:assert";
import { describe, it } from "node:test";
import { type LexedMarkdown, lexGrownMarkdown, lexMarkdownTokens } from "../src/components/markdown.ts";

const PIECES = [
	"plain words here",
	"한국어 문장입니다. **굵게** 그리고 `code`",
	"\n\n",
	"\n\n",
	"\n\n",
	"\n",
	"# heading",
	"- item",
	"  continued",
	"1. first",
	"2. second",
	"> quote",
	"> [ref]: https://example.com/quoted",
	"```ts\nconst a = 1;\n",
	"```",
	"    indented",
	"| a | b |\n| - | - |\n| 1 | 2 |",
	"---",
	"===",
	"<div>",
	"</div>",
	"<!-- open",
	"-->",
	"<a href='x'>",
	"</a>",
	"<pre>",
	"[ref]",
	"[ref]: https://example.com",
	"https://example.com/a",
	"$$x^2",
	"$$",
	"\\[y",
	"\\]",
	"~~gone~~",
	"\tTab",
	"\r\n",
	"*",
	"_",
	" ",
];

function sequence(seed: number): (limit: number) => number {
	let state = seed;
	return (limit) => {
		state = (state * 48271) % 2147483647;
		return state % limit;
	};
}

describe("lexing Markdown that grows", () => {
	it("gives the tokens of lexing the whole text, whatever arrives next", () => {
		for (let seed = 1; seed <= 400; seed++) {
			const next = sequence(seed);
			const source = Array.from({ length: 24 }, () => PIECES[next(PIECES.length)]).join("");
			let last: LexedMarkdown | undefined;
			for (let end = 1; end <= source.length; end += 1 + next(7)) {
				const text = source.slice(0, end);
				const tokens = lexGrownMarkdown(text, last);
				const whole = lexMarkdownTokens(text);
				assert.deepStrictEqual([...tokens], [...whole], JSON.stringify(text));
				assert.deepStrictEqual(Reflect.get(tokens, "links"), Reflect.get(whole, "links"), JSON.stringify(text));
				last = { text, tokens };
			}
		}
	});

	it("gives them for blocks that later text joins or closes", () => {
		for (const source of [
			"1. a\n\n2. b\n\ntext\n\n3. c",
			"- a\n\n- b\n\n  more\n\ntext",
			"intro\n\n$$x\n\ny\n$$\n\ntext",
			"intro\n\n\\[x\n\ny\n\\]\n\ntext",
			"a\tb\n\nc\r\n\r\nd\n\ntext",
			"<div>\n\ntext\n\n</div>\n\n<!-- a\n\nb -->\n\ntext",
			"    code\n\n    more\n\ntext",
			"> a\n\n> b\n\ntext",
		]) {
			let last: LexedMarkdown | undefined;
			for (let end = 1; end <= source.length; end++) {
				const text = source.slice(0, end);
				const tokens = lexGrownMarkdown(text, last);
				assert.deepStrictEqual([...tokens], [...lexMarkdownTokens(text)], JSON.stringify(text));
				last = { text, tokens };
			}
		}
	});

	it("keeps the blocks before the last one, and lexes them again when the text defines a link", () => {
		const text = "# Title\n\nfirst\n\n- a\n- b\n\nsecond [ref]\n\nthird";
		const last = { text, tokens: lexMarkdownTokens(text) };
		const grown = lexGrownMarkdown(`${text} grows`, last);
		assert.ok(grown.length > 4);
		for (let index = 0; index < grown.length - 1; index++) assert.strictEqual(grown[index], last.tokens[index]);

		const defined = lexGrownMarkdown(`${text}\n\n[ref]: https://example.com`, last);
		assert.notStrictEqual(defined[0], last.tokens[0]);
	});
});
