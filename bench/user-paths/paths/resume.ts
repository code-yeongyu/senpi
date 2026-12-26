import type { Measurement, PathDefinition, Sample } from "../path.ts";
import { lastAnswer } from "../seed-session.ts";
import { shows } from "../steps.ts";

const MESSAGES = 5_000;
const PROBE = "q";

async function resume(sample: Sample): Promise<Measurement> {
	const sessionFile = sample.seedSession(MESSAGES);
	const first = sample.open();
	await first.ready();
	await first.quit();
	const omo = sample.open(sessionFile);
	const paintedAt = await omo.composerShows("");
	omo.type(PROBE);
	const [echoedAt, historyAt] = await Promise.all([
		omo.composerShows(PROBE),
		omo.waitFor("the end of the seeded history", shows(lastAnswer(MESSAGES))),
	]);
	return omo.measure(omo.start, [echoedAt - omo.startedAt], {
		composerMs: [paintedAt - omo.startedAt],
		historyMs: [historyAt - omo.startedAt],
	});
}

export const path: PathDefinition = {
	id: "resume",
	rank: 10,
	ranked: "Session resume and open",
	action:
		"Open an existing session of 5,000 messages, with omo started before in the same home: process start until a character typed at the first empty composer shows (wallMs); composerMs is when that composer appeared, historyMs when the last answer of the history did",
	run: (session) => session.sample({ variant: "5000-messages" }, resume),
};
