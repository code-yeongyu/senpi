import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BenchError } from "../errors.ts";
import type { Measurement, ModelTurn, PathDefinition, Sample, ToolCall } from "../path.ts";
import { compose, shows } from "../steps.ts";

const CALLS = 20;
const ANSWER = "All files are read.";

interface Step {
	readonly tool: "read" | "bash";
	readonly file: string;
	/** Only the file holds this, so a request that carries it proves that the tool ran. */
	readonly content: string;
	readonly call: ToolCall;
}

function step(index: number): Step {
	const file = `note-${index}.txt`;
	const content = `content ${index * 7919}`;
	const id = `call-${index}`;
	if (index % 2 === 0) return { tool: "read", file, content, call: { id, name: "read", args: { path: file } } };
	const code = `print((await tool.bash({ command: "cat ${file}" })).text)`;
	const args = { language: "js", summary: `Print ${file}`, code };
	return { tool: "bash", file, content, call: { id, name: "eval", args } };
}

const STEPS = Array.from({ length: CALLS }, (_, index) => step(index));

const TURNS: readonly ModelTurn[] = [
	...STEPS.map(({ call }, index) =>
		// The pause inside the first answer is where the measurement starts, so the cost of Enter stays out of it.
		index === 0
			? { text: "Reading the files.", chunks: 2, chunkDelayMs: 300, toolCalls: [call] }
			: { toolCalls: [call] },
	),
	{ text: ANSWER },
];

async function takeTurn(sample: Sample): Promise<Measurement> {
	for (const { file, content } of STEPS) writeFileSync(join(sample.cwd, file), `${content}\n`);
	const omo = sample.open();
	await compose(omo, "read the files");
	omo.type("\r");
	await omo.request(1);
	const from = omo.mark();
	const times: { readonly tool: Step["tool"]; readonly ms: number }[] = [];
	for (const [index, { tool, content, call }] of STEPS.entries()) {
		const answeredAt = await omo.answered(index + 1);
		const next = await omo.request(index + 2);
		times.push({ tool, ms: next.receivedAt - answeredAt });
		const result = next.last;
		if (result?.role !== "tool" || result.text.trim() !== content) {
			throw new BenchError(`${call.name} call ${index + 1} returned ${JSON.stringify(result)}, not "${content}"`);
		}
	}
	const cells = sample.cellRuns();
	const msOf = (tool: Step["tool"]) => times.filter((time) => time.tool === tool).map((time) => time.ms);
	const measured = omo.measure(
		from,
		times.map((time) => time.ms),
		{
			readWallMs: msOf("read"),
			bashWallMs: msOf("bash"),
			cellRunMs: cells.map((cell) => cell.wallMs),
			bashRunMs: cells.flatMap((cell) => cell.toolMs),
		},
	);
	const recorded = cells.filter((cell) => cell.toolMs.length === 1).length;
	if (recorded !== msOf("bash").length) {
		throw new BenchError(`omo recorded ${recorded} cells with one bash call, not ${msOf("bash").length}`);
	}
	await omo.waitFor("the final answer", shows(ANSWER));
	return measured;
}

export const path: PathDefinition = {
	id: "tool-turn",
	rank: 5,
	ranked: "Tool call",
	action:
		"Run one tool call of a 20-call turn: last byte of the answer with the call sent until the fake server has received the request with its result",
	run: (session) => session.sample({ variant: "read-and-bash", turns: TURNS }, takeTurn),
};
