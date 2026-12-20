import assert from "node:assert";
import { describe, it } from "node:test";
import { Box } from "../src/components/box.ts";
import { Text } from "../src/components/text.ts";

// A box keeps the padded row of every child line that is unchanged at its index; every render must equal a fresh box's.

const red = (text: string): string => `\x1b[41m${text}\x1b[49m`;
const blue = (text: string): string => `\x1b[44m${text}\x1b[49m`;
const PIECES = [
	"alpha",
	"beta gamma",
	"漢字かな",
	"데이터 흐름",
	"\x1b[31mred\x1b[39m",
	"\x1b[1mbold\x1b[22m",
	"wide".repeat(9),
];

function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function words(random: () => number): string {
	const count = 1 + Math.floor(random() * 5);
	return Array.from({ length: count }, () => PIECES[Math.floor(random() * PIECES.length)] ?? "").join(" ");
}

/** Mostly grows the last line, as a stream does; sometimes adds, rewrites, inserts or drops a line. */
function edit(lines: string[], random: () => number): string[] {
	const next = [...lines];
	const roll = random();
	const at = Math.floor(random() * next.length);
	if (roll < 0.45) next[next.length - 1] = `${next.at(-1) ?? ""} ${words(random)}`;
	else if (roll < 0.65) next.push(words(random));
	else if (roll < 0.8) next[at] = words(random);
	else if (roll < 0.9) next.splice(at, 0, words(random));
	else if (next.length > 1) next.splice(at, 1);
	return next;
}

function freshRender(texts: readonly string[], bg: (text: string) => string, width: number): string[] {
	const box = new Box(1, 1, bg);
	for (const text of texts) box.addChild(new Text(text, 0, 0));
	return box.render(width);
}

describe("Box row reuse", () => {
	it("renders like a fresh box through edits, background changes and resizes", () => {
		for (let seed = 1; seed <= 30; seed++) {
			const random = seededRandom(seed);
			let lines = ["first line", words(random)];
			const title = new Text("title", 0, 0);
			const body = new Text(lines.join("\n"), 0, 0);
			let bg = red;
			let width = 40;
			const box = new Box(1, 1, bg);
			box.addChild(title);
			box.addChild(body);
			for (let step = 0; step < 40; step++) {
				const roll = random();
				if (roll < 0.1) {
					bg = bg === red ? blue : red;
					box.setBgFn(bg);
				} else if (roll < 0.2) {
					width = 12 + Math.floor(random() * 60);
				} else {
					lines = edit(lines, random);
					body.setText(lines.join("\n"));
				}
				assert.deepStrictEqual(
					box.render(width),
					freshRender(["title", lines.join("\n")], bg, width),
					`seed ${seed} step ${step}`,
				);
			}
		}
	});

	it("pads again only the rows whose line changed", () => {
		let padded = 0;
		const bg = (text: string): string => {
			padded++;
			return red(text);
		};
		const lines = Array.from({ length: 30 }, (_, index) => `line ${index}`);
		const body = new Text(lines.join("\n"), 0, 0);
		const box = new Box(1, 1, bg);
		box.addChild(body);
		box.render(40);
		body.setText([...lines.slice(0, -1), "line 29 grew"].join("\n"));
		padded = 0;
		box.render(40);
		// The background sample, then the one changed row.
		assert.strictEqual(padded, 2);
	});
});
