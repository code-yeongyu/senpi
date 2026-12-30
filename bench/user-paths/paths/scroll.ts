import { BenchError } from "../errors.ts";
import type { Measurement, PathDefinition, Sample } from "../path.ts";
import type { OmoTerminal } from "../terminal.ts";
import { openWholeTranscript, TRANSCRIPT, turnsOn } from "../whole-transcript.ts";

const PAGES = 25;
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const LAST_TURN = TRANSCRIPT / 2;

interface View {
	readonly at: number;
	readonly turns: readonly number[];
}

/** Resolves with the first frame whose top and bottom turn both satisfy `moved`, given the turns in `before`. */
async function nextView(
	omo: OmoTerminal,
	label: string,
	before: readonly number[],
	moved: (now: number, then: number) => boolean,
): Promise<View> {
	const [top = 0, bottom = 0] = [before.at(0), before.at(-1)];
	let turns: readonly number[] = [];
	const at = await omo.waitFor(label, (screen) => {
		turns = turnsOn(screen);
		const [nowTop, nowBottom] = [turns.at(0), turns.at(-1)];
		return nowTop !== undefined && nowBottom !== undefined && moved(nowTop, top) && moved(nowBottom, bottom);
	});
	return { at, turns };
}

async function scroll(sample: Sample): Promise<Measurement> {
	const omo = await openWholeTranscript(sample, "fullscreen");
	const start = await nextView(omo, "the end of the transcript", [], (now) => now > 0);
	if (start.turns.at(-1) !== LAST_TURN) throw new BenchError(`the view starts at ${start.turns}, not at the end`);
	const from = omo.mark();
	const views = [start.turns];
	const page = async (key: string, label: string, moved: (now: number, then: number) => boolean): Promise<number> => {
		await omo.quiet();
		const sentAt = omo.type(key);
		const { at, turns } = await nextView(omo, label, views.at(-1) ?? [], moved);
		views.push(turns);
		return at - sentAt;
	};
	const upMs: number[] = [];
	const downMs: number[] = [];
	for (let press = 1; press <= PAGES; press++) {
		upMs.push(await page(PAGE_UP, `page up ${press}`, (now, then) => now < then));
	}
	for (let press = 1; press <= PAGES; press++) {
		downMs.push(await page(PAGE_DOWN, `page down ${press}`, (now, then) => now > then));
	}
	const measured = omo.measure(from, [...upMs, ...downMs], { upMs, downMs });
	const last = views.at(-1);
	if (last?.at(-1) !== LAST_TURN) throw new BenchError(`${PAGES} pages up and down ended at ${last}, not at the end`);
	return measured;
}

export const path: PathDefinition = {
	id: "scroll",
	rank: 7,
	ranked: "Long transcript scroll and resize",
	action:
		"Page through the transcript in fullscreen mode: Page Up or Page Down byte written until the frame that shows the next page is read",
	run: (session) => session.sample({ variant: `${TRANSCRIPT}-messages` }, scroll),
};
