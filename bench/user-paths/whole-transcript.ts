import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BenchError } from "./errors.ts";
import type { Sample } from "./path.ts";
import { lastAnswer } from "./seed-session.ts";
import { shows } from "./steps.ts";
import type { OmoTerminal, Screen } from "./terminal.ts";

export const TRANSCRIPT = 5_000;
/** omo cuts a restored session down to what fits the model, so the model has to hold all of TRANSCRIPT. */
const CONTEXT_WINDOW = 1_000_000;

/**
 * Opens a session of TRANSCRIPT messages with every one of them in the transcript, and waits until omo is idle.
 * Paging through a transcript is a feature of the fullscreen mode; the regular mode leaves it to the terminal.
 */
export async function openWholeTranscript(sample: Sample, tuiMode: "regular" | "fullscreen"): Promise<OmoTerminal> {
	const session = sample.seedSession(TRANSCRIPT);
	const agentDir = join(dirname(session), "../agent");
	const models = join(agentDir, "models.json");
	const widened = readFileSync(models, "utf8").replace(/("contextWindow":\s*)\d+/g, `$1${CONTEXT_WINDOW}`);
	writeFileSync(models, widened);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ tuiMode }));
	const omo = sample.open(session);
	const answer = lastAnswer(TRANSCRIPT);
	await omo.waitFor(`the seeded history (${answer})`, shows(answer));
	await omo.ready();
	await omo.idle();
	if (readFileSync(session, "utf8").includes('"type":"compaction"')) {
		throw new BenchError(`omo shortened the ${TRANSCRIPT}-message transcript when it opened the session`);
	}
	return omo;
}

/** The turns of the seeded session that have a line on screen, from top to bottom. */
export function turnsOn(screen: Screen): readonly number[] {
	const lines = screen.rows().join("\n");
	const mentions = [...lines.matchAll(/(?:question |Answer |Item |result_)(\d+)/g)];
	return [...new Set(mentions.map(([, turn]) => Number(turn)))];
}
