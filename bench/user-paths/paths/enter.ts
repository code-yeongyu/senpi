import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BenchError } from "../errors.ts";
import type { Measurement, PathDefinition, Sample } from "../path.ts";
import { compose, LONG_SESSION, openLongSession, shows } from "../steps.ts";
import type { OmoTerminal } from "../terminal.ts";

const PROMPT = "say hello";
const WARM_UP = "warm up";
const ANSWER = "Hello from the fake model.";

/**
 * Answers one prompt before the measured one. The first prompt of a fresh session loads modules lazily and
 * compiles them, which cost 60 to 120 ms more in some fresh homes than in others; a later prompt does not.
 */
async function warmUp(omo: OmoTerminal): Promise<void> {
	await compose(omo, WARM_UP);
	omo.type("\r");
	await omo.request(1);
	await omo.waitFor("the warm-up answer", shows(ANSWER));
	await omo.idle();
}

/**
 * omo's memory reflection starts a model turn of its own once a long session settles after a turn, with the
 * same fake model the driver scripts; switching it off keeps that background turn out of the measured prompt.
 */
function disableReflection(sample: Sample): void {
	const configDir = join(sample.cwd, ".omo");
	mkdirSync(configDir, { recursive: true });
	writeFileSync(join(configDir, "omo.json"), JSON.stringify({ memory: { reflection: { enabled: false } } }));
}

async function pressEnter(omo: OmoTerminal, history: number): Promise<Measurement> {
	await warmUp(omo);
	await compose(omo, PROMPT);
	const from = omo.mark();
	const sentAt = omo.type("\r");
	const request = await omo.request(2);
	const measured = omo.measure(from, [request.receivedAt - sentAt]);
	const last = request.messages.at(-1);
	if (last?.role !== "user" || !last.text.includes(PROMPT)) {
		throw new BenchError(`the request does not end with the prompt but with ${JSON.stringify(last)}`);
	}
	if (request.messages.length <= history) {
		throw new BenchError(`the request has ${request.messages.length} messages, fewer than its ${history} of history`);
	}
	await omo.waitFor("the answer", shows(ANSWER));
	return measured;
}

export const path: PathDefinition = {
	id: "enter",
	rank: 3,
	action:
		"Send a prompt after one answered prompt: Enter byte written until the fake server has received the full model request",
	async run(session) {
		const turns = [{ text: ANSWER }];
		await session.sample({ variant: "empty", turns }, (sample) => {
			disableReflection(sample);
			return pressEnter(sample.open(), 0);
		});
		await session.sample({ variant: "2000-messages", turns }, async (sample) => {
			disableReflection(sample);
			return pressEnter(await openLongSession(sample), LONG_SESSION);
		});
	},
};
