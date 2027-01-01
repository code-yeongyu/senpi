import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BenchError } from "./errors.ts";
import { LARGE_SESSION_CONTEXT_WINDOW } from "./large-session.ts";
import { modelContextMetrics } from "./model-context.ts";
import type { Measurement, ModelRequest, PathDefinition, Sample } from "./path.ts";
import { compose, shows } from "./steps.ts";
import { ORDINARY_SETTLE_METRIC, ordinarySettleOf } from "./turn-rows.ts";

const TURNS = 6;
const PROMPT = "say hello";

export interface SessionSize {
	readonly variant: string;
	readonly bytes: number;
}

/** The screen still holds the previous turn's answer, so each turn's answer carries its own number. */
function answerOf(turn: number): string {
	return `Hello from the fake model, turn ${turn}.`;
}

function perTurn(prefix: string, values: readonly number[]): Readonly<Record<string, readonly number[]>> {
	const metrics: Record<string, readonly number[]> = {};
	for (const [index, value] of values.entries()) metrics[`${prefix}${index + 1}Ms`] = [value];
	return metrics;
}

async function takeTurns(sample: Sample, bytes: number): Promise<Measurement> {
	// A settled long session makes memory reflection start a model turn of its own on the fake model.
	const configDir = join(sample.cwd, ".omo");
	mkdirSync(configDir, { recursive: true });
	writeFileSync(join(configDir, "omo.json"), JSON.stringify({ memory: { reflection: { enabled: false } } }));
	const seeded = sample.seedLargeSession(bytes);
	const omo = sample.open(seeded.file);
	await omo.waitFor(`the seeded history (${seeded.lastAnswer})`, shows(seeded.lastAnswer));
	await omo.ready();
	await omo.idle();
	await omo.quiet();
	const walls: number[] = [];
	const prompts: number[] = [];
	const settles: number[] = [];
	let last: ModelRequest | undefined;
	const from = omo.mark();
	for (let turn = 1; turn <= TURNS; turn++) {
		await compose(omo, PROMPT);
		const sentAt = omo.type("\r");
		const request = await omo.request(turn);
		if (request.messageCount <= seeded.messages) {
			throw new BenchError(
				`turn ${turn} carries ${request.messageCount} messages, not more than the ${seeded.messages} seeded; last ${JSON.stringify(request.last)}`,
			);
		}
		const answeredAt = await omo.answered(turn);
		const shownAt = await omo.waitFor(`answer ${turn}`, shows(answerOf(turn)));
		const idleAt = await omo.idle();
		walls.push(shownAt - sentAt);
		prompts.push(request.receivedAt - sentAt);
		settles.push(idleAt - answeredAt);
		last = request;
	}
	if (last === undefined) throw new BenchError("no turn was measured");
	return omo.measure(from, walls, {
		...perTurn("turn", walls),
		...perTurn("settle", settles),
		[ORDINARY_SETTLE_METRIC]: [ordinarySettleOf(settles)],
		promptMs: prompts,
		...modelContextMetrics(last),
	});
}

export function sessionTurnPath(id: string, sizes: readonly SessionSize[], megabytes: string): PathDefinition {
	return {
		id,
		rank: 10,
		ranked: "Session resume and open",
		action:
			"Run one turn of a seeded session, six turns in a row: Enter byte until the fake model's answer is on the screen (wallMs and turn1Ms..turn6Ms are the six turns). promptMs is Enter until the fake server has the request; settle1Ms..settle6Ms is the end of the answer until omo is idle, one per turn, and settleOrdinaryMs is the mean settle of turns 2, 3, 5 and 6. The session holds about " +
			megabytes,
		async run(session) {
			const turns = Array.from({ length: TURNS }, (_, index) => ({ text: answerOf(index + 1) }));
			for (const { variant, bytes } of sizes) {
				await session.sample({ variant, turns, contextWindow: LARGE_SESSION_CONTEXT_WINDOW }, (sample) =>
					takeTurns(sample, bytes),
				);
			}
		},
	};
}
