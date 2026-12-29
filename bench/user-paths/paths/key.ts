import type { Measurement, PathDefinition } from "../path.ts";
import { openLongSession } from "../steps.ts";
import type { OmoTerminal } from "../terminal.ts";

const KEYS = "abcdefghij".repeat(5);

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

export const path: PathDefinition = {
	id: "key",
	rank: 2,
	ranked: "Key press to glyph",
	action: "Type one character: key byte written until the frame that shows it is read",
	async run(session) {
		await session.sample({ variant: "empty" }, (sample) => typeKeys(sample.open()));
		await session.sample({ variant: "2000-messages" }, async (sample) => typeKeys(await openLongSession(sample)));
	},
};
