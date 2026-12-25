import type { Measurement, PathDefinition, Sample } from "../path.ts";
import { lastAnswer } from "../seed-session.ts";
import type { OmoTerminal } from "../terminal.ts";

const KEYS = "abcdefghij".repeat(5);
const LONG_SESSION = 2_000;

async function typeKeys(omo: OmoTerminal): Promise<Measurement> {
	await omo.ready();
	await omo.idle();
	const from = omo.mark();
	const wallMs: number[] = [];
	for (const [index, key] of [...KEYS].entries()) {
		await omo.quiet();
		const sentAt = omo.type(key);
		wallMs.push((await omo.composerShows(KEYS.slice(0, index + 1))) - sentAt);
	}
	return omo.measure(from, wallMs);
}

async function openLongSession(sample: Sample): Promise<OmoTerminal> {
	const omo = sample.open(sample.seedSession(LONG_SESSION));
	const answer = lastAnswer(LONG_SESSION);
	await omo.waitFor(`the seeded history (${answer})`, (screen) =>
		screen.rows().some((row: string) => row.includes(answer)),
	);
	return omo;
}

export const path: PathDefinition = {
	id: "key",
	rank: 2,
	action: "Type one character: key byte written until the frame that shows it is read",
	async run(session) {
		await session.sample({ variant: "empty" }, (sample) => typeKeys(sample.open()));
		await session.sample({ variant: "2000-messages" }, async (sample) => typeKeys(await openLongSession(sample)));
	},
};
