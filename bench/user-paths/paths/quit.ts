import { existsSync } from "node:fs";
import { BenchError } from "../errors.ts";
import type { Measurement, PathDefinition, Sample } from "../path.ts";
import { processesOf } from "../sample-processes.ts";
import { compose, shows } from "../steps.ts";

const ANSWER = "Goodbye for now.";
const FAREWELL = "To resume this session:";
const LIMIT_MS = 20_000;
/** The driver reads these from processes that still run; after a quit wait4 has CPU and peak memory but not these. */
const LOST_WITH_THE_PROCESS = new Set(["bytesRead", "bytesWritten"]);

/** Resolves with the moment none of `pids` runs any more. */
async function allGone(pids: readonly number[]): Promise<number> {
	const giveUpAt = performance.now() + LIMIT_MS;
	for (;;) {
		const left = pids.filter((pid) => existsSync(`/proc/${pid}`));
		if (left.length === 0) return performance.now();
		if (performance.now() > giveUpAt) throw new BenchError(`still running after the quit: ${left.join(", ")}`);
		await Bun.sleep(1);
	}
}

async function quit(sample: Sample): Promise<Measurement> {
	const omo = sample.open();
	await compose(omo, "say goodbye");
	omo.type("\r");
	await omo.waitFor("the answer", shows(ANSWER));
	await omo.idle();
	await omo.quiet();
	const running = await processesOf(sample);
	if (running.length === 0) throw new BenchError("found no process of omo to watch");
	const from = omo.mark();
	const sentAt = performance.now();
	const [exitedAt] = await Promise.all([
		omo.quit().then(() => performance.now()),
		omo.waitFor("the resume command", shows(FAREWELL)),
	]);
	const goneAt = await allGone(running);
	const late = await processesOf(sample);
	if (late.length > 0) throw new BenchError(`the quit left processes behind: ${late.join(", ")}`);
	const { actions, metrics } = omo.measure(from, [goneAt - sentAt], { omoExitMs: [exitedAt - sentAt] });
	const observed = Object.entries(metrics).filter(([name]) => !LOST_WITH_THE_PROCESS.has(name));
	return { actions, metrics: Object.fromEntries(observed) };
}

export const path: PathDefinition = {
	id: "quit",
	rank: 15,
	ranked: "Quit",
	action:
		"Leave omo after one answered prompt: Ctrl+D byte written until no process of the sample runs (wallMs) and until omo itself has exited (omoExitMs). cpuMs and peakRssMb are wait4's figures for the engine process (the driver's direct child) at its exit, CPU counted from the mark's /proc reading to that total; counts are /proc before the exit and wait4 switches",
	run: (session) => session.sample({ variant: "after-one-turn", turns: [{ text: ANSWER }] }, quit),
};
