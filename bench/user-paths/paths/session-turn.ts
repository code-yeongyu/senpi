import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BenchError } from "../errors.ts";
import { LARGE_SESSION_CONTEXT_WINDOW } from "../large-session.ts";
import { modelContextMetrics } from "../model-context.ts";
import type { Measurement, ModelRequest, PathDefinition, Sample } from "../path.ts";
import { compose, shows } from "../steps.ts";

const SIZES = [
	{ variant: "7 MB", bytes: 7_000_000 },
	{ variant: "25 MB", bytes: 25_000_000 },
	{ variant: "106 MB", bytes: 106_000_000 },
] as const;
const TURNS = 6;
const PROMPT = "say hello";
const ANSWER = "Hello from the fake model.";

function perTurn(walls: readonly number[]): Readonly<Record<string, readonly number[]>> {
	const metrics: Record<string, readonly number[]> = {};
	for (const [index, wall] of walls.entries()) metrics[`turn${index + 1}Ms`] = [wall];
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
		if (request.messages.length <= seeded.messages) {
			throw new BenchError(
				`turn ${turn} carries ${request.messages.length} messages, not more than the ${seeded.messages} seeded: ${request.messages.map((message) => `${message.role}:${message.text.slice(0, 60)}`).join(" | ")}`,
			);
		}
		const answeredAt = await omo.answered(turn);
		await omo.waitFor(`answer ${turn}`, shows(ANSWER));
		const idleAt = await omo.idle();
		walls.push(idleAt - sentAt);
		prompts.push(request.receivedAt - sentAt);
		settles.push(idleAt - answeredAt);
		last = request;
	}
	if (last === undefined) throw new BenchError("no turn was measured");
	return omo.measure(from, walls, {
		...perTurn(walls),
		promptMs: prompts,
		settleMs: settles,
		...modelContextMetrics(last),
	});
}

export const path: PathDefinition = {
	id: "session-turn",
	rank: 22,
	action:
		"Run one turn of a seeded session, six turns in a row: Enter byte until omo is idle after the fake model's answer. wallMs and turn1Ms..turn6Ms are the six turns; promptMs is Enter until the fake server has the request and settleMs the end of the answer until omo is idle. The session holds about 7, 25 or 106 MB",
	async run(session) {
		for (const { variant, bytes } of SIZES) {
			await session.sample({ variant, turns: [{ text: ANSWER }], contextWindow: LARGE_SESSION_CONTEXT_WINDOW }, (sample) =>
				takeTurns(sample, bytes),
			);
		}
	},
};
