import { BenchError } from "../errors.ts";
import type { Measurement, PathDefinition } from "../path.ts";
import { compose, LONG_SESSION, openLongSession, shows } from "../steps.ts";
import type { OmoTerminal } from "../terminal.ts";

const PROMPT = "say hello";
const ANSWER = "Hello from the fake model.";

async function pressEnter(omo: OmoTerminal, history: number): Promise<Measurement> {
	await compose(omo, PROMPT);
	const from = omo.mark();
	const sentAt = omo.type("\r");
	const request = await omo.request(1);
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
	action: "Send a prompt: Enter byte written until the fake server has received the full model request",
	async run(session) {
		const turns = [{ text: ANSWER }];
		await session.sample({ variant: "empty", turns }, (sample) => pressEnter(sample.open(), 0));
		await session.sample({ variant: "2000-messages", turns }, async (sample) =>
			pressEnter(await openLongSession(sample), LONG_SESSION),
		);
	},
};
