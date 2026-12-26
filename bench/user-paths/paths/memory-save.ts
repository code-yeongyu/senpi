import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BenchError } from "../errors.ts";
import { identityDir, JOURNAL_ROWS, writeJournal } from "../memory-journal.ts";
import { modelContextMetrics } from "../model-context.ts";
import type { Measurement, ModelTurn, PathDefinition, Sample } from "../path.ts";
import { compose, shows } from "../steps.ts";

const ANSWER = "Saved.";
const AGENT = "work";
const NOTE_PATH = "reference/notes/bench-note.md";
const TURNS: readonly ModelTurn[] = [
	{
		toolCalls: [
			{
				id: "memory-save-1",
				name: "memory",
				args: {
					command: "create",
					reason: "bench memory save",
					file_path: NOTE_PATH,
					description: "Bench note",
					file_text: "Saved by the user-path benchmark.",
					source: "agent",
				},
			},
		],
	},
	{ text: ANSWER },
];

function configure(sample: Sample): void {
	const dir = join(sample.cwd, ".omo");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "omo.json"), JSON.stringify({ memory: { agent: AGENT, reflection: { enabled: false } } }));
}

async function saveMemory(sample: Sample): Promise<Measurement> {
	configure(sample);
	const omo = sample.open(sample.seedSession(2));
	await omo.waitFor("the seeded history", shows("result_1"));
	await omo.ready();
	await omo.idle();
	const identity = identityDir(dirname(sample.cwd), AGENT);
	writeJournal(identity, JOURNAL_ROWS);
	await compose(omo, "save what you learned");
	const from = omo.mark();
	const sentAt = omo.type("\r");
	await omo.request(1);
	const answeredAt = await omo.answered(1);
	const second = await omo.request(2);
	const result = second.last;
	if (result?.role !== "tool") {
		throw new BenchError(`the memory call did not return a tool result: ${JSON.stringify(result)}`);
	}
	const saved = join(identity, "repo", NOTE_PATH);
	if (!existsSync(saved)) {
		throw new BenchError(`the memory file was not saved at ${saved}; tool result: ${result.text.slice(0, 300)}`);
	}
	const measured = omo.measure(from, [second.receivedAt - answeredAt], {
		...modelContextMetrics(second),
		fromEnterMs: [second.receivedAt - sentAt],
	});
	await omo.waitFor("the final answer", shows(ANSWER));
	return measured;
}

export const path: PathDefinition = {
	id: "memory-save",
	rank: 18,
	ranked: "OpenCode and Codex plugin init and hooks",
	action:
		"Save one memory entry through the memory tool in a session whose memory journal holds 50,000 rows: last byte of the answer carrying the memory call until the fake server has received the request with the tool result. fromEnterMs is the Enter byte until that request",
	run: (session) => session.sample({ variant: "50000-journal-rows", turns: TURNS }, saveMemory),
};
