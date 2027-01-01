import assert from "node:assert";
import { describe, it } from "node:test";
import { Text } from "../src/components/text.ts";

// Text re-wraps only the lines that changed after its last line's start; every render must equal a fresh Text's.

function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const PIECES = [
	"alpha",
	"beta gamma",
	"漢字かな",
	"데이터 흐름",
	"👨‍👩‍👧",
	"unbroken".repeat(5),
	"\ttabbed",
	"  ",
	"end.",
	"\x1b[31m",
	"\x1b[1m",
	"\x1b[22m",
	"\x1b[39m",
	"\x1b[0m",
	"\x1b[38;5;208m",
	"\x1b[48;5;24m",
	"\x1b[4m",
	"\x1b[24m",
	"\x1b]8;;https://example.com\x1b\\",
	"\x1b]8;;\x1b\\",
	"\n",
	"\n",
	"\n",
	"\r\n",
	"\r",
];

function pick<T>(random: () => number, items: readonly T[]): T {
	const item = items[Math.floor(random() * items.length)];
	if (item === undefined) throw new Error("empty pick");
	return item;
}

function chunk(random: () => number): string {
	let text = "";
	const count = 1 + Math.floor(random() * 8);
	for (let index = 0; index < count; index++) text += `${pick(random, PIECES)}${random() < 0.5 ? " " : ""}`;
	return text;
}

/** Mostly appends, as a stream does; sometimes rewrites the last line, edits earlier text, truncates or blanks. */
function mutate(text: string, random: () => number): string {
	const roll = random();
	if (roll < 0.6) return text + chunk(random);
	if (roll < 0.75) return text.slice(0, text.lastIndexOf("\n") + 1) + chunk(random);
	if (roll < 0.85 && text.length > 0) {
		const at = Math.floor(random() * text.length);
		return `${text.slice(0, at)}${chunk(random)}${text.slice(at + 1)}`;
	}
	if (roll < 0.95) return text.slice(0, Math.floor(random() * text.length));
	return random() < 0.5 ? "" : "  \n ";
}

describe("Text", () => {
	it("renders every grown or edited text exactly like a fresh Text", () => {
		const background = (line: string) => `\x1b[44m${line}\x1b[49m`;
		const layouts: [number, number, ((line: string) => string) | undefined][] = [
			[0, 0, undefined],
			[1, 1, undefined],
			[2, 0, background],
		];
		for (let seed = 1; seed <= 40; seed++) {
			for (const [paddingX, paddingY, bg] of layouts) {
				const random = seededRandom(seed * 31 + paddingX);
				const reused = new Text("", paddingX, paddingY, bg);
				let text = "";
				for (let step = 0; step < 40; step++) {
					text = mutate(text, random);
					reused.setText(text);
					const widths = step % 7 === 6 ? [23, 40] : [40];
					for (const width of widths) {
						const fresh = new Text(text, paddingX, paddingY, bg).render(width);
						assert.deepStrictEqual(reused.render(width), fresh, `seed ${seed} step ${step} width ${width}`);
					}
				}
			}
		}
	});

	it("keeps the wrapped lines and the revision when set to the same text", () => {
		const text = new Text("alpha beta gamma\ndelta", 0, 0);
		const lines = text.render(10);
		const revision = text.getRenderRevision();
		text.setText("alpha beta gamma\ndelta");
		assert.strictEqual(text.getRenderRevision(), revision);
		assert.strictEqual(text.render(10), lines);
	});
});
