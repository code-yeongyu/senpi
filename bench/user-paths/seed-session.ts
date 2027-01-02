import { writeFileSync } from "node:fs";
import { join } from "node:path";

const SESSION_ID = "0199aaaa-0000-7000-8000-00000000abcd";
const BASE_MS = Date.parse("2026-01-01T00:00:00.000Z");
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } as const;

export { SESSION_ID };

/** Text the last answer of a seeded session carries, so a path can see that the history was loaded. */
export const lastAnswer = (messages: number): string => `result_${messages / 2}`;

const answerText = (turn: number): string =>
	[
		`## Answer ${turn}`,
		`Item ${turn} is handled by \`module_${turn}.ts\`. It parses the input, **validates** the schema and returns:`,
		`\`\`\`ts\nexport function handle${turn}() { return "result_${turn}"; }\n\`\`\``,
	].join("\n\n");

/** Writes a session of alternating user and assistant messages, the last one in the past, and returns its file. */
export function writeSession(sessionDir: string, cwd: string, messages: number): string {
	const base = BASE_MS;
	const stamp = (at: number) => ({ timestamp: new Date(at).toISOString() });
	const lines: object[] = [{ type: "session", version: 3, id: SESSION_ID, ...stamp(base), cwd }];
	for (let index = 1; index <= messages; index++) {
		const at = base + index;
		const turn = Math.ceil(index / 2);
		const message =
			index % 2 === 1
				? {
						role: "user",
						content: [{ type: "text", text: `question ${turn}: explain item ${turn}` }],
						timestamp: at,
					}
				: {
						role: "assistant",
						content: [{ type: "text", text: answerText(turn) }],
						api: "openai-completions",
						provider: "mock",
						model: "mock-model",
						usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: NO_COST },
						stopReason: "stop",
						timestamp: at,
					};
		lines.push({
			type: "message",
			id: `m-${index}`,
			parentId: index === 1 ? null : `m-${index - 1}`,
			...stamp(at),
			message,
		});
	}
	const file = join(sessionDir, `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`);
	writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
	return file;
}
