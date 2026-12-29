import { readFileSync } from "node:fs";
import { join } from "node:path";
import { property } from "./json.ts";
import type { CellRun } from "./path.ts";

/** omo keeps new sessions below the agent dir; a seeded one stays where it was written. */
const SESSION_FILES = ["agent/sessions/**/*.jsonl", "sessions/**/*.jsonl"] as const;

/** Reads the finished `eval` cells from the session files below a sample's home. */
export function readCellRuns(home: string): readonly CellRun[] {
	return SESSION_FILES.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync(home)])
		.flatMap((file) => readFileSync(join(home, file), "utf8").trimEnd().split("\n"))
		.flatMap((line) => cellRunOf(property(JSON.parse(line), "message")));
}

function cellRunOf(message: unknown): readonly CellRun[] {
	const details = property(message, "details");
	const callId = property(message, "toolCallId");
	const wallMs = property(details, "wallDurationMs");
	if (property(message, "toolName") !== "eval" || typeof callId !== "string" || typeof wallMs !== "number") return [];
	const calls = property(details, "toolCalls");
	const durations: readonly unknown[] = Array.isArray(calls) ? calls.map((call) => property(call, "durationMs")) : [];
	return [{ callId, wallMs, toolMs: durations.filter((duration) => typeof duration === "number") }];
}
