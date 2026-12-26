import type { PathDefinition } from "../path.ts";
import type { OmoTerminal } from "../terminal.ts";

const PROBE = "q";

/** Types the probe as soon as the composer is painted; returns the time from process start to its echo. */
async function launchToEcho(omo: OmoTerminal): Promise<number> {
	await omo.composerShows("");
	omo.type(PROBE);
	return (await omo.composerShows(PROBE)) - omo.startedAt;
}

export const path: PathDefinition = {
	id: "launch",
	rank: 1,
	ranked: "Launch",
	action: "Start omo and type: process start until the first typed character shows in the composer",
	async run(session) {
		await session.sample({ variant: "cold" }, async (sample) => {
			sample.dropPageCache();
			const omo = sample.open();
			return omo.measure(omo.start, [await launchToEcho(omo)]);
		});
		await session.sample({ variant: "warm" }, async (sample) => {
			const first = sample.open();
			await first.ready();
			await first.quit();
			const omo = sample.open();
			return omo.measure(omo.start, [await launchToEcho(omo)]);
		});
	},
};
