import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Model, UserMessage } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/context-room";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { describe, expect, it } from "vitest";
import { convertToLlm } from "../../src/core/messages.ts";
import {
	buildSessionContext,
	type CompactionEntry,
	type SessionEntry,
	SessionManager,
	type SessionMessageEntry,
} from "../../src/core/session-manager.ts";

const START = Date.parse("2026-12-25T00:00:00.000Z");
const BEFORE_COMPACTION = 174_708;
const AFTER_COMPACTION = 59_756;
const BACKWARD_STEPS_MS = [100, 740, 2_000, 14_000, 60_000, 120_000];

const model: Model<"anthropic-messages"> = {
	id: "claude-test",
	name: "Claude Test",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
};

function entry(id: string, parentId: string | null, message: SessionMessageEntry["message"]): SessionMessageEntry {
	return { type: "message", id, parentId, timestamp: new Date(START).toISOString(), message };
}

function user(id: string, parentId: string | null, timestamp: number): SessionMessageEntry {
	return entry(id, parentId, { role: "user", content: "go on", timestamp });
}

function answer(
	id: string,
	parentId: string,
	timestamp: number,
	tokens: number,
	stopReason: AssistantMessage["stopReason"] = "toolUse",
): SessionMessageEntry {
	return entry(id, parentId, {
		role: "assistant",
		content: [{ type: "toolCall", id: `call-${id}`, name: "read", arguments: {} }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
		usage: {
			input: tokens,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: tokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp,
	});
}

function result(id: string, answerId: string, timestamp: number): SessionMessageEntry {
	return entry(id, answerId, {
		role: "toolResult",
		toolCallId: `call-${answerId}`,
		toolName: "read",
		content: [{ type: "text", text: "word ".repeat(20_000) }],
		isError: false,
		timestamp,
	});
}

function compaction(id: string, parentId: string, timestamp: number, firstKeptEntryId: string): CompactionEntry {
	return {
		type: "compaction",
		id,
		parentId,
		timestamp: new Date(timestamp).toISOString(),
		summary: "what happened so far",
		firstKeptEntryId,
		tokensBefore: 187_350,
	};
}

/** A long answer and its result are retained, then the clock moves back by `stepMs` before the summary is recorded. */
function compactedSession(stepMs: number): SessionEntry[] {
	return [
		user("u1", null, START - 20_000),
		answer("a1", "u1", START, BEFORE_COMPACTION),
		result("r1", "a1", START + 10),
		compaction("c1", "r1", START + 20 - stepMs, "a1"),
	];
}

function withNextAnswer(entries: SessionEntry[], stepMs: number): SessionEntry[] {
	return [
		...entries,
		answer("a2", "c1", START + 220 - stepMs, AFTER_COMPACTION),
		result("r2", "a2", START + 230 - stepMs),
	];
}

function request(entries: SessionEntry[], leafId?: string) {
	return normalizeContext({ messages: convertToLlm(buildSessionContext(entries, leafId).messages) });
}

const usedTokens = (entries: SessionEntry[], leafId?: string) =>
	estimateContextTokens(request(entries, leafId)).usageTokens;

// senpi#9666: a backward clock step made usage from before the compaction look current.
describe("context size after a compaction when the clock moved back", () => {
	it.each([0, ...BACKWARD_STEPS_MS])("admits the first request after the compaction (%i ms back)", (stepMs) => {
		const context = request(compactedSession(stepMs));

		expect(clampMaxTokensToContext(model, context, model.maxTokens)).toBe(model.maxTokens);
		expect(estimateContextTokens(context).usageTokens).toBe(0);
	});

	it.each([0, ...BACKWARD_STEPS_MS])("counts from the first answer after the compaction (%i ms back)", (stepMs) => {
		const context = request(withNextAnswer(compactedSession(stepMs), stepMs));

		expect(clampMaxTokensToContext(model, context, model.maxTokens)).toBe(model.maxTokens);
		expect(estimateContextTokens(context).usageTokens).toBe(AFTER_COMPACTION);
	});

	it("reads a reopened session file the same way", async () => {
		const directory = mkdtempSync(join(tmpdir(), "senpi-backward-clock-"));
		try {
			const file = join(directory, "session.jsonl");
			const header = {
				type: "session",
				version: 3,
				id: "clock",
				timestamp: new Date(START).toISOString(),
				cwd: directory,
			};
			const entries = withNextAnswer(compactedSession(2_000), 2_000);
			writeFileSync(file, [header, ...entries].map((line) => `${JSON.stringify(line)}\n`).join(""));

			const reopened = await SessionManager.open(file, directory);
			const { messages } = await reopened.buildSessionContext();

			expect(estimateContextTokens(convertToLlm(messages)).usageTokens).toBe(AFTER_COMPACTION);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("follows the selected branch, not the messages it shares with a compacted one", () => {
		const entries = [
			...withNextAnswer(compactedSession(2_000), 2_000),
			user("side", "r1", START + 40),
			compaction("c-side", "side", START - 5_000, "a1"),
		];

		expect(usedTokens(entries, "r2")).toBe(AFTER_COMPACTION);
		expect(usedTokens(entries, "side")).toBe(BEFORE_COMPACTION);
		expect(usedTokens(entries, "c-side")).toBe(0);
		expect(usedTokens(entries, "r2")).toBe(AFTER_COMPACTION);
	});

	it("applies the newest of several compactions", () => {
		const entries = [...withNextAnswer(compactedSession(2_000), 2_000), compaction("c2", "r2", START - 9_000, "a1")];

		expect(usedTokens(entries)).toBe(0);
		expect(usedTokens([...entries, answer("a3", "c2", START - 8_900, 41_000)])).toBe(41_000);
	});

	it("does not take a retained answer recorded in the same millisecond as the summary", () => {
		const entries = compactedSession(20);

		expect(usedTokens(entries)).toBe(0);
	});

	it("accepts retained messages of old records that carry no time", () => {
		const entries = withNextAnswer(compactedSession(0), 0);
		for (const old of entries.slice(0, 3)) {
			if (old.type === "message") Reflect.deleteProperty(old.message, "timestamp");
		}

		expect(usedTokens(entries)).toBe(AFTER_COMPACTION);
	});

	it("counts from the first answer when nothing was retained but the pinned first message looks newer", () => {
		const message: UserMessage = { role: "user", content: "go on", timestamp: START };
		const entries = [
			entry("u1", null, message),
			{ ...compaction("c1", "u1", START - 2_000, "c1"), firstUserMessage: { entryId: "u1", message } },
			answer("a2", "c1", START - 1_800, AFTER_COMPACTION),
		];

		expect(usedTokens(entries)).toBe(AFTER_COMPACTION);
	});

	it("does not count a failed retained answer, which no request carries", () => {
		const entries = [
			user("u1", null, START - 20_000),
			answer("a1", "u1", START, BEFORE_COMPACTION),
			result("r1", "a1", START + 10),
			answer("failed", "r1", START + 12, BEFORE_COMPACTION, "error"),
			compaction("c1", "failed", START - 1_980, "a1"),
			answer("a2", "c1", START - 1_780, AFTER_COMPACTION),
		];

		expect(usedTokens(entries)).toBe(AFTER_COMPACTION);
	});

	it("still ignores an answer that was requested before the summary but recorded after it", () => {
		const entries = [...compactedSession(0), answer("late", "c1", START + 15, BEFORE_COMPACTION)];

		expect(usedTokens(entries)).toBe(0);
	});
});
