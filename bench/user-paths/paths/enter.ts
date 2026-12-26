import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BenchError } from "../errors.ts";
import { modelContextMetrics } from "../model-context.ts";
import type { Measurement, PathDefinition, Sample } from "../path.ts";
import { compose, LONG_SESSION, openLongSession, shows } from "../steps.ts";
import type { OmoTerminal } from "../terminal.ts";

const PROMPT = "say hello";
const WARM_UP = "warm up";
const ANSWER = "Hello from the fake model.";

/**
 * omo's memory reflection starts a model turn of its own once a long session settles after a turn, with the
 * same fake model the driver scripts; switching it off keeps that background turn out of the measured prompt.
 */
function disableReflection(sample: Sample): void {
	const configDir = join(sample.cwd, ".omo");
	mkdirSync(configDir, { recursive: true });
	writeFileSync(join(configDir, "omo.json"), JSON.stringify({ memory: { reflection: { enabled: false } } }));
}

/** Opens the sample's session: an empty one, or the seeded LONG_SESSION-message one. */
async function openSession(sample: Sample, history: number): Promise<OmoTerminal> {
	return history === 0 ? sample.open() : openLongSession(sample);
}

/** Answers one prompt before the measured one, so the measured prompt is not the session's first. */
async function warmUp(omo: OmoTerminal): Promise<void> {
	await compose(omo, WARM_UP);
	omo.type("\r");
	await omo.request(1);
	await omo.waitFor("the warm-up answer", shows(ANSWER));
	await omo.idle();
}

/** Types PROMPT, presses Enter and times the Enter byte until the fake server has received request `turn`. */
async function pressEnter(omo: OmoTerminal, history: number, turn: number): Promise<Measurement> {
	await compose(omo, PROMPT);
	const from = omo.mark();
	const sentAt = omo.type("\r");
	const request = await omo.request(turn);
	const measured = omo.measure(from, [request.receivedAt - sentAt], modelContextMetrics(request));
	const last = request.last;
	if (last?.role !== "user" || !last.text.includes(PROMPT)) {
		throw new BenchError(`the request does not end with the prompt but with ${JSON.stringify(last)}`);
	}
	if (request.messageCount <= history) {
		throw new BenchError(`the request has ${request.messageCount} messages, fewer than its ${history} of history`);
	}
	await omo.waitFor("the answer", shows(ANSWER));
	return measured;
}

async function firstPrompt(sample: Sample, history: number): Promise<Measurement> {
	return pressEnter(await openSession(sample, history), history, 1);
}

async function secondPrompt(sample: Sample, history: number): Promise<Measurement> {
	disableReflection(sample);
	const omo = await openSession(sample, history);
	await warmUp(omo);
	return pressEnter(omo, history, 2);
}

export const path: PathDefinition = {
	id: "enter",
	rank: 3,
	ranked: "Enter to request sent",
	action:
		"Send a prompt: Enter byte written until the fake server has received the full model request. First prompt: default omo configuration (memory reflection as shipped, no warm-up). Second prompt, reflection off: the next prompt in the same session after one answered warm-up prompt, with memory.reflection.enabled=false in the sample's .omo/omo.json",
	async run(session) {
		const turns = [{ text: ANSWER }];
		await session.sample({ variant: "empty, first prompt", turns }, (sample) => firstPrompt(sample, 0));
		await session.sample({ variant: "2000-messages, first prompt", turns }, (sample) =>
			firstPrompt(sample, LONG_SESSION),
		);
		await session.sample({ variant: "empty, second prompt, reflection off", turns }, (sample) =>
			secondPrompt(sample, 0),
		);
		await session.sample({ variant: "2000-messages, second prompt, reflection off", turns }, (sample) =>
			secondPrompt(sample, LONG_SESSION),
		);
	},
};
