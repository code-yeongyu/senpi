import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { SESSION_ID } from "./seed-session.ts";

/** The mock model must hold a whole large session, so a large-session path widens its context window to this. */
export const LARGE_SESSION_CONTEXT_WINDOW = 60_000_000;

const BASE_MS = Date.parse("2026-01-01T00:00:00.000Z");
const NO_COST = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 } as const;
const WORDS = (
	"handler record owner lock retry store test change early return value parser stream queue worker session budget " +
	"timer cache index schema branch commit reader writer socket frame token model prompt answer error cause result module " +
	"build check guard signal event state order input output buffer window screen button layout color motion report number " +
	"table column query plan graph node edge weight cost price time clock second minute memory page block thread process"
).split(" ");

/** Deterministic text of exactly `bytes` characters; the same bytes and seed always give the same text. */
export function largeText(bytes: number, seed: number): string {
	let state = (seed * 1664525 + 1013904223) >>> 0;
	const sentences: string[] = [];
	let length = 0;
	while (length < bytes) {
		state = (state * 1664525 + 1013904223) >>> 0;
		const count = 8 + (state % 9);
		const words: string[] = [];
		for (let index = 0; index < count; index++) {
			state = (state * 1664525 + 1013904223) >>> 0;
			words.push(WORDS[state % WORDS.length] ?? "word");
		}
		const sentence = `${words.join(" ")}.`;
		sentences.push(sentence.charAt(0).toUpperCase() + sentence.slice(1));
		length += sentence.length + 1;
	}
	return sentences.join(" ").slice(0, bytes);
}

export interface LargeSession {
	readonly file: string;
	/** The text of the short last message, so a path can wait for omo to show the history. */
	readonly lastAnswer: string;
	readonly bytes: number;
	readonly messages: number;
}

/** Writes an alternating user and assistant session of about `targetBytes` bytes and returns its path. */
export function writeLargeSession(sessionDir: string, cwd: string, targetBytes: number): LargeSession {
	mkdirSync(sessionDir, { recursive: true });
	const file = join(sessionDir, `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`);
	const fd = openSync(file, "w");
	let stamp = BASE_MS;
	let written = 0;
	let messages = 0;
	let pair = 0;
	const chunks: string[] = [];
	let pending = 0;
	const write = (line: string): void => {
		chunks.push(line);
		written += line.length + 1;
		pending += line.length + 1;
		messages++;
		if (pending > 4_000_000) flush();
	};
	const flush = (): void => {
		if (chunks.length === 0) return;
		writeSync(fd, `${chunks.join("\n")}\n`);
		chunks.length = 0;
		pending = 0;
	};
	const at = (): string => new Date((stamp += 1000)).toISOString();
	write(JSON.stringify({ type: "session", version: 3, id: SESSION_ID, timestamp: at(), cwd }));
	let previous = "session";
	while (written < targetBytes - 2000) {
		pair++;
		const size = 1500 + ((pair * 7919) % 3500);
		const text = largeText(size, pair);
		const userId = `m-${pair * 2 - 1}`;
		write(
			JSON.stringify({
				type: "message",
				id: userId,
				parentId: previous,
				timestamp: at(),
				message: { role: "user", content: [{ type: "text", text: `question ${pair}: ${text}` }], timestamp: stamp },
			}),
		);
		const assistantId = `m-${pair * 2}`;
		write(
			JSON.stringify({
				type: "message",
				id: assistantId,
				parentId: userId,
				timestamp: at(),
				message: {
					role: "assistant",
					content: [{ type: "text", text }],
					api: "openai-completions",
					provider: "mock",
					model: "mock-model",
					usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: NO_COST },
					stopReason: "stop",
					timestamp: stamp,
				},
			}),
		);
		previous = assistantId;
	}
	const lastAnswer = `result_${pair}`;
	write(
		JSON.stringify({
			type: "message",
			id: "m-final",
			parentId: previous,
			timestamp: at(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: lastAnswer }],
				api: "openai-completions",
				provider: "mock",
				model: "mock-model",
				usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: NO_COST },
				stopReason: "stop",
				timestamp: stamp,
			},
		}),
	);
	flush();
	closeSync(fd);
	return { file, lastAnswer, bytes: written, messages };
}
