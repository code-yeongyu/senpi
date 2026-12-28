// Editor line render boundaries: a keyword touching a mention's edge is not inside the mention.
import assert from "node:assert";
import { describe, it } from "node:test";
import { renderEditorLine } from "../src/components/editor-line-render.ts";

const firstGrapheme = (text: string): string => Array.from(text)[0] ?? "";
const mentionStyle = (text: string): string => `(${text})`;
const keywordStyle = (text: string, index: number, length: number): string => `<${index}/${length}:${text}>`;

describe("editor line render mention and keyword boundaries", () => {
	it("styles a keyword that begins where a mention ends", () => {
		const result = renderEditorLine({
			text: "abcdef",
			mentions: [{ start: 0, end: 3 }],
			mentionStyle,
			keywords: [{ start: 3, end: 6, runStart: 3, runLength: 3 }],
			keywordStyle,
			cursor: undefined,
			firstGrapheme,
		});

		assert.strictEqual(result.text, "(abc)<0/3:d><1/3:e><2/3:f>");
	});

	it("styles a keyword that ends where a mention begins", () => {
		const result = renderEditorLine({
			text: "abcdef",
			mentions: [{ start: 3, end: 6 }],
			mentionStyle,
			keywords: [{ start: 0, end: 3, runStart: 0, runLength: 3 }],
			keywordStyle,
			cursor: undefined,
			firstGrapheme,
		});

		assert.strictEqual(result.text, "<0/3:a><1/3:b><2/3:c>(def)");
	});
});
