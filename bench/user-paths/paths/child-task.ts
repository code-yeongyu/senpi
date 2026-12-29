import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BenchError } from "../errors.ts";
import type { Measurement, ModelRequest, ModelTurn, PathDefinition, Sample } from "../path.ts";
import { compose, shows } from "../steps.ts";

const CATEGORY = "quick";
/** Routes the child to the only model there is; the categories of omo itself name models of real providers. */
const CONFIG = { categories: { [CATEGORY]: { models: ["mock/mock-model"] } } };
const CHILD_PROMPT = "Reply with the word 7919 and stop.";
const REPLY = "Reply 7919.";
const ANSWER = "The child task has reported back.";

const TURNS: readonly ModelTurn[] = [
	{
		text: "Starting a child task.",
		// The pause is where the measurement starts, so the cost of Enter stays out of it.
		chunks: 2,
		chunkDelayMs: 300,
		toolCalls: [
			{
				id: "call-child",
				name: "task",
				args: { category: CATEGORY, prompt: CHILD_PROMPT, run_in_background: true, task_summary: "Say 7919" },
			},
		],
	},
	// One answer goes to the child and one to the parent that has just started it, whichever asks first.
	{ text: REPLY },
	{ text: REPLY },
	{ text: ANSWER },
];

const last = (request: ModelRequest) => request.last;
const isChild = (request: ModelRequest): boolean =>
	last(request)?.role === "user" && last(request)?.text.includes(CHILD_PROMPT) === true;

async function runChild(sample: Sample): Promise<Measurement> {
	mkdirSync(join(sample.cwd, ".omo"));
	writeFileSync(join(sample.cwd, ".omo", "omo.json"), JSON.stringify(CONFIG));
	const omo = sample.open();
	await compose(omo, "start a child task");
	omo.type("\r");
	await omo.request(1);
	const from = omo.mark();
	const calledAt = await omo.answered(1);
	const requests = [await omo.request(2), await omo.request(3)];
	const child = requests.find(isChild);
	const parent = requests.find((request) => last(request)?.role === "tool");
	if (child === undefined || parent === undefined) {
		throw new BenchError(`no child and parent request but ${JSON.stringify(requests.map(last))}`);
	}
	const wake = await omo.request(4);
	const childAnsweredAt = await child.answeredAt;
	if ((await parent.answeredAt) >= childAnsweredAt) {
		throw new BenchError("the child answered before the parent's turn was over, so nothing had to be woken");
	}
	const report = last(wake);
	if (report?.role !== "user" || !report.text.includes(REPLY)) {
		throw new BenchError(`the parent was woken without the child's reply, by ${JSON.stringify(report)}`);
	}
	const measured = omo.measure(from, [child.receivedAt - calledAt], { wakeMs: [wake.receivedAt - childAnsweredAt] });
	await omo.waitFor("the answer to the child's report", shows(ANSWER));
	return measured;
}

export const path: PathDefinition = {
	id: "child-task",
	rank: 8,
	ranked: "Child task",
	action:
		"Hand work to a background child task: last byte of the answer with the task call sent until the fake server has received the child's first request (wallMs), and last byte of the child's answer sent until it has received the request that tells the parent (wakeMs)",
	run: (session) => session.sample({ variant: "one-background-child", turns: TURNS }, runChild),
};
