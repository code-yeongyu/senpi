import type { Sample } from "./path.ts";
import { lastAnswer } from "./seed-session.ts";
import type { OmoTerminal, Screen } from "./terminal.ts";

export const LONG_SESSION = 2_000;

export const shows =
	(text: string) =>
	(screen: Screen): boolean =>
		screen.rows().some((row: string) => row.includes(text));

/** Opens a session of LONG_SESSION messages and waits until its history is on screen. */
export async function openLongSession(sample: Sample): Promise<OmoTerminal> {
	const omo = sample.open(sample.seedSession(LONG_SESSION));
	const answer = lastAnswer(LONG_SESSION);
	await omo.waitFor(`the seeded history (${answer})`, shows(answer));
	return omo;
}

/** Waits for the end of startup and types `prompt`, so that Enter is the next thing omo has to handle. */
export async function compose(omo: OmoTerminal, prompt: string): Promise<void> {
	await omo.ready();
	await omo.idle();
	omo.type(prompt);
	await omo.composerShows(prompt);
	await omo.quiet();
}
