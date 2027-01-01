/** An answer may repeat a block of lines on purpose; that is no runaway loop (senpi#10148). */
import { expect, it } from "vitest";
import { collapseDetector } from "../../src/core/extensions/builtin/ttsr/detectors/collapse.ts";

const FENCE = "```";
const CARD = `<div class="card">
  <h3>Title</h3>
  <p>Some text for the card</p>
  <a href="#">More</a>
  <span>tag</span>
</div>
`;
const numbered = (lines: number, text: string) =>
	Array.from({ length: lines }, (_, index) => `  ${index}: ${text}\n`).join("");

it.each([
	["eight equal HTML cards", CARD.repeat(8)],
	["seven equal YAML jobs", numbered(10, "run the usual thing").repeat(7)],
	["six equal blocks of a test's output", numbered(8, "expected the value to be there").repeat(6)],
])("lets %s in a code block through", (_name, block) => {
	const answer = `Here it is:\n${FENCE}\n${block}${FENCE}\n`;
	const state = collapseDetector.createState();
	const context = { source: "text", streamKey: "0", generation: 1 } as const;
	const hits = [...answer].map((character) => collapseDetector.checkDelta(state, character, context));
	expect(hits.filter((hit) => hit !== null)).toEqual([]);
});
