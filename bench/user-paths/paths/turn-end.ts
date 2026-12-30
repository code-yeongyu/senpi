import type { Measurement, PathDefinition, Sample } from "../path.ts";
import { compose, shows } from "../steps.ts";

const KEY = "q";
/** Sent in chunks, so the answer is already on screen and its cost paid when the last byte ends the turn. */
const ANSWER = { text: "This turn is now complete.", chunks: 5, chunkDelayMs: 100 };

async function endTurn(sample: Sample): Promise<Measurement> {
	const omo = sample.open();
	await compose(omo, "say something");
	omo.type("\r");
	await omo.request(1);
	const from = omo.mark();
	const endedAt = await omo.answered(1);
	omo.type(KEY);
	const echoedAt = await omo.composerShows(KEY);
	const idleAt = await omo.idle();
	const measured = omo.measure(from, [echoedAt - endedAt], { idleMs: [idleAt - endedAt] });
	await omo.waitFor("the full answer", shows(ANSWER.text));
	return measured;
}

export const path: PathDefinition = {
	id: "turn-end",
	rank: 6,
	ranked: "Turn end",
	action:
		"Get the prompt back: last byte of the final answer sent until a character typed at that moment shows (wallMs) and until omo stops using CPU (idleMs)",
	run: (session) => session.sample({ variant: "short-answer", turns: [ANSWER] }, endTurn),
};
