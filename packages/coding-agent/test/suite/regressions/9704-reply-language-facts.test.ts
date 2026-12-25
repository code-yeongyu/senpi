import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { buildCompactionContext } from "../../../src/core/extensions/builtin/compaction/context-pipeline.ts";
import { createEmergencyPruneLatch } from "../../../src/core/extensions/builtin/compaction/emergency-prune.ts";
import { convertToLlm } from "../../../src/core/messages.ts";
import { REPLY_LANGUAGE_NOTE_MIN_CHARS } from "../../../src/core/user-language.ts";
import { assistantMsg } from "../../utilities.ts";
import { createHarness, type Harness } from "../harness.ts";
import { observeKeptFacts } from "../../../src/core/message-facts.ts";

// senpi#9704: the language of a user message and the length of a tool result are facts about the message, so
// converting an unchanged history reads neither again.

// The suite-wide guard re-reads a message on every hit, which is what these tests count.
observeKeptFacts(undefined);

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

/** A session whose user, tool-result and custom text counts how often anything reads it. */
function countedHistory() {
	const counter = { reads: 0 };
	const block = (text: string) => ({
		type: "text" as const,
		get text() {
			counter.reads++;
			return text;
		},
	});
	const call = (id: string): AgentMessage => ({
		...assistantMsg(""),
		content: [{ type: "toolCall", id, name: "read", arguments: {} }],
		stopReason: "toolUse",
	});
	const result = (id: string): ToolResultMessage => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [block("every check is green ".repeat(REPLY_LANGUAGE_NOTE_MIN_CHARS / 10))],
		isError: false,
		timestamp: 3,
	});
	const messages: AgentMessage[] = [
		{ role: "user", content: [block("빌드 로그 확인해줘")], timestamp: 1 },
		call("a"),
		result("a"),
		{ role: "user", content: [block("앞으로 답변은 영어로 해줘")], timestamp: 4 },
		{ role: "custom", customType: "notice", content: [block("a notice")], display: false, timestamp: 5 },
		call("b"),
		result("b"),
	];
	return { counter, messages };
}

describe("reply-language facts (senpi#9704)", () => {
	it("converts an unchanged history without reading user or tool text again", () => {
		const { counter, messages } = countedHistory();
		const first = convertToLlm(messages);
		expect(first).toHaveLength(messages.length + 1);
		expect(counter.reads).toBeGreaterThan(0);

		counter.reads = 0;
		const second = convertToLlm(messages);
		const reads = counter.reads;

		expect(reads).toBe(0);
		expect(second).toEqual(first);
	});

	it("reads only the added message when the history grows", () => {
		const { counter, messages } = countedHistory();
		convertToLlm(messages);
		const added = countedHistory();
		added.counter.reads = 0;

		counter.reads = 0;
		convertToLlm([...messages, assistantMsg("done"), ...added.messages.slice(0, 1)]);

		expect(counter.reads).toBe(0);
		expect(added.counter.reads).toBeGreaterThan(0);
	});

	it("builds the next request of an unchanged session without reading its user, tool or notice text", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { counter, messages } = countedHistory();
		const request = () =>
			buildCompactionContext({
				event: { type: "context", messages },
				ctx: harness.getExtensionRunner().createContext(),
				contextWindow: 1_000_000,
				promptContextWindow: 1_000_000,
				toolAdmissionEnabled: true,
				breakerFallback: false,
				laneOwnsCompaction: false,
				emergencyPruneLatch: createEmergencyPruneLatch(),
			});
		request();

		counter.reads = 0;
		request();

		expect(counter.reads).toBe(0);
	});
});
