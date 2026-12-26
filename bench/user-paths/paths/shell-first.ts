import { BenchError } from "../errors.ts";
import { modelContextMetrics } from "../model-context.ts";
import type { Measurement, ModelTurn, PathDefinition, Sample, ToolCall } from "../path.ts";
import { compose, LONG_SESSION, openLongSession, shows } from "../steps.ts";
import type { OmoTerminal } from "../terminal.ts";

const ANSWER = "The shell answered.";
const CONTENT = "first-shell-7919";
const CALL: ToolCall = {
	id: "first-bash-1",
	name: "eval",
	args: {
		language: "js",
		summary: "First shell command",
		code: `print((await tool.bash({ command: "echo ${CONTENT}" })).text)`,
	},
};
const TURNS: readonly ModelTurn[] = [{ toolCalls: [CALL] }, { text: ANSWER }];

async function openSession(sample: Sample, history: number): Promise<OmoTerminal> {
	return history === 0 ? sample.open() : openLongSession(sample);
}

async function firstShell(sample: Sample, history: number): Promise<Measurement> {
	const omo = await openSession(sample, history);
	await compose(omo, "run my first shell command");
	const from = omo.mark();
	const sentAt = omo.type("\r");
	const first = await omo.request(1);
	const answeredAt = await omo.answered(1);
	const second = await omo.request(2);
	const result = second.last;
	if (result?.role !== "tool" || !result.text.includes(CONTENT)) {
		throw new BenchError(`the shell result is missing: ${JSON.stringify(result)}`);
	}
	const measured = omo.measure(from, [second.receivedAt - answeredAt], {
		...modelContextMetrics(second),
		fromEnterMs: [second.receivedAt - sentAt],
		answerMs: [answeredAt - first.receivedAt],
	});
	await omo.waitFor("the final answer", shows(ANSWER));
	return measured;
}

export const path: PathDefinition = {
	id: "shell-first",
	rank: 5,
	ranked: "Tool call",
	action:
		"Run the first shell command after a model answer: last byte of the answer carrying the tool call until the fake server has received the request with the command's output. fromEnterMs is the Enter byte until that request and answerMs the answer itself",
	async run(session) {
		await session.sample({ variant: "empty", turns: TURNS }, (sample) => firstShell(sample, 0));
		await session.sample({ variant: "2000-messages", turns: TURNS }, (sample) => firstShell(sample, LONG_SESSION));
	},
};
