import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SESSION_ID } from "./seed-session.ts";

/** Journal rows a memory save is measured against: 25,000 user rows and 25,000 assistant rows. */
export const JOURNAL_ROWS = 50_000;
const CAPTURED_AT = "2026-01-01T00:00:00.000Z";

/** The memory identity directory the session's memory wiring created for `agent`, e.g. `work-1a2b3c4d`. */
export function identityDir(home: string, agent: string): string {
	const agents = join(home, ".omo", "memory", "agents");
	const dirs = readdirSync(agents)
		.filter((name) => name === agent || name.startsWith(`${agent}-`))
		.sort();
	const first = dirs[0];
	if (first === undefined) throw new Error(`no memory identity for agent ${agent} under ${agents}`);
	return join(agents, first);
}

/** Writes `rows` alternating user and assistant journal rows and a fully reflected state, and returns the directory. */
export function writeJournal(identity: string, rows: number = JOURNAL_ROWS): string {
	if (rows % 2 !== 0) throw new Error("journal rows must be even");
	const dir = join(identity, "runtime", "transcripts", SESSION_ID);
	mkdirSync(dir, { recursive: true });
	const turns = rows / 2;
	const lines: string[] = [];
	for (let turn = 1; turn <= turns; turn++) {
		lines.push(
			JSON.stringify({
				kind: "user",
				text: `question ${turn}`,
				captured_at: CAPTURED_AT,
				source_line_id: `u${turn}:user`,
				source_message_id: `u${turn}`,
			}),
		);
		lines.push(
			JSON.stringify({
				kind: "assistant",
				text: `answer ${turn}`,
				captured_at: CAPTURED_AT,
				source_line_id: `a${turn}:assistant`,
				source_message_id: `a${turn}`,
			}),
		);
	}
	writeFileSync(join(dir, "transcript.jsonl"), `${lines.join("\n")}\n`);
	writeFileSync(
		join(dir, "state.json"),
		`${JSON.stringify({
			schema_version: "v3_assistant_steps",
			reflected_through_message_id: `a${turns}`,
			total_completed_steps: turns,
			reflected_completed_steps: turns,
			steps_since_last_successful_reflection: 0,
			last_reflection_succeeded_at: CAPTURED_AT,
			consecutive_failures: 0,
		})}\n`,
	);
	return dir;
}
