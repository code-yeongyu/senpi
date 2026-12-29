import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identityDir, JOURNAL_ROWS, writeJournal } from "./memory-journal.ts";
import { SESSION_ID } from "./seed-session.ts";

describe("writeJournal", () => {
	test("writes 50,000 alternating rows and a settled state whose assistant rows match", () => {
		const dir = mkdtempSync(join(tmpdir(), "memory-journal-"));
		try {
			const out = writeJournal(dir);
			expect(out).toContain(join("runtime", "transcripts", SESSION_ID));
			const transcript = readFileSync(join(out, "transcript.jsonl"), "utf8").trim().split("\n");
			expect(transcript.length).toBe(JOURNAL_ROWS);
			const rows = transcript.map((line) => JSON.parse(line));
			const assistants = rows.filter((row) => row.kind === "assistant");
			expect(assistants.length).toBe(JOURNAL_ROWS / 2);
			expect(new Set(rows.map((row) => row.source_line_id)).size).toBe(JOURNAL_ROWS);
			const state = JSON.parse(readFileSync(join(out, "state.json"), "utf8"));
			expect(state.total_completed_steps).toBe(assistants.length);
			expect(state.reflected_completed_steps).toBe(assistants.length);
			expect(state.steps_since_last_successful_reflection).toBe(0);
			expect(state.reflected_through_message_id).toBe(assistants.at(-1).source_message_id);
			expect(statSync(join(out, "transcript.jsonl")).size).toBeGreaterThan(5_000_000);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("refuses an odd row count so user and assistant rows stay paired", () => {
		const dir = mkdtempSync(join(tmpdir(), "memory-journal-"));
		try {
			expect(() => writeJournal(dir, 3)).toThrow("even");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("identityDir", () => {
	test("finds the agent's identity directory and refuses a missing one", () => {
		const dir = mkdtempSync(join(tmpdir(), "memory-identity-"));
		try {
			const agents = join(dir, ".omo", "memory", "agents");
			mkdirSync(join(agents, "work-1a2b3c4d"), { recursive: true });
			mkdirSync(join(agents, "other-9999"), { recursive: true });
			expect(identityDir(dir, "work")).toBe(join(agents, "work-1a2b3c4d"));
			expect(() => identityDir(dir, "missing")).toThrow("no memory identity");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
