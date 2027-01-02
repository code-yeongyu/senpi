import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type JsonObject,
	type TextContent,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { weightedChars } from "../../src/core/string-token-weight.ts";
import { estimateTokens, estimateTokensAfresh } from "../../src/core/compaction/index.ts";
import { estimateTotalTokens } from "../../src/core/compaction/overflow-retry.ts";
import { messageEdited } from "../../src/core/message-facts.ts";

describe("constant-time base token estimates (senpi#8979)", () => {
	it("does not serialize an unrelated field to validate a length or a fixed value", () => {
		const messages: AgentMessage[] = [
			{ role: "user", content: "hello", timestamp: 1 },
			{ role: "custom", customType: "note", content: "a".repeat(511), display: true, timestamp: 2 },
			{ role: "branchSummary", summary: "a".repeat(512), fromId: null, timestamp: 3 },
			{ role: "compactionSummary", summary: "abc", tokensBefore: 500, timestamp: 4 },
			{ role: "configurationUpdate", effort: "high", content: [{ type: "text", text: "ignored" }], timestamp: 5 },
		];
		let reads = 0;
		for (const message of messages) {
			Object.defineProperty(message, "timestamp", {
				enumerable: true,
				get() {
					reads++;
					return 1;
				},
			});
		}

		expect(messages.map(estimateTokens)).toEqual([2, 128, 128, 1, 0]);
		expect(messages.map(estimateTokens)).toEqual([2, 128, 128, 1, 0]);
		expect(reads).toBe(0);
	});

	it("re-evaluates the same object across the 512-character boundary in both directions", () => {
		const message: UserMessage = { role: "user", content: "a".repeat(511), timestamp: 1 };
		expect(estimateTokensAfresh(message)).toBe(128);
		message.content = "a".repeat(512);
		expect(estimateTokensAfresh(message)).toBe(512);
		message.content = "a".repeat(255) + " " + "a".repeat(256);
		expect(estimateTokensAfresh(message)).toBe(128);
		message.content = "tiny";
		expect(estimateTokensAfresh(message)).toBe(1);
		message.content = [
			{ type: "text", text: "a".repeat(512) },
			{ type: "image", data: "", mimeType: "image/png" },
		];
		expect(estimateTokensAfresh(message)).toBe(1712);
		message.content = "";
		expect(estimateTokensAfresh(message)).toBe(0);
	});

	it("keeps the CJK wire correction for content and ignores non-wire details when the base estimate needs no scan", () => {
		const details = { note: "漢字" };
		const message: UserMessage = { role: "user", content: "한글", details, timestamp: 1 };
		expect(estimateTokens(message)).toBe(1);
		expect(estimateTotalTokens([message])).toBe(2);
		details.note = "한글".repeat(100);
		expect(estimateTokens(message)).toBe(1);
		expect(estimateTotalTokens([message])).toBe(2);
		message.content = "한글漢字";
		messageEdited(message);
		expect(estimateTokens(message)).toBe(1);
		expect(estimateTotalTokens([message])).toBe(3);
	});

	it("keeps a circular tool call and circular custom content finite", () => {
		const args: JsonObject = { text: "한글" };
		args.self = args;
		const customBlock: TextContent & { self?: unknown } = { type: "text", text: "메모" };
		customBlock.self = customBlock;
		const messages: AgentMessage[] = [
			fauxAssistantMessage([fauxToolCall("write", args)], { stopReason: "toolUse", timestamp: 2 }),
			{ role: "custom", customType: "note", content: [customBlock], display: true, timestamp: 3 },
		];
		for (const message of messages) {
			const tokens = estimateTotalTokens([message]);
			expect(Number.isFinite(tokens)).toBe(true);
			expect(tokens).toBeGreaterThan(0);
		}
	});

	it("gives an unknown extension role a finite estimate", () => {
		const message = { role: "extensionNote", content: "한글 메모", timestamp: 1 } as unknown as AgentMessage;
		const tokens = estimateTotalTokens([message]);
		expect(Number.isFinite(tokens)).toBe(true);
		expect(tokens).toBeGreaterThan(0);
	});

	it("preserves the UTF-16 length rule and weighted runs on circular messages", () => {
		const details: Record<string, unknown> = {};
		details.self = details;
		const message: UserMessage = { role: "user", content: "a🙂b\ud800", details, timestamp: 1 };
		expect(estimateTokensAfresh(message)).toBe(2);
		message.content = "a".repeat(512);
		expect(estimateTokensAfresh(message)).toBe(512);
		message.content = "a".repeat(511);
		expect(estimateTokensAfresh(message)).toBe(128);
		message.content = "/".repeat(512);
		expect(estimateTokensAfresh(message)).toBe(512);
	});

	it("weights a 10 MB unbroken base64 string iteratively without blowing the V8 regex stack", () => {
		const size = 10 * 1024 * 1024;
		const huge = "A".repeat(size);
		expect(weightedChars(huge)).toBe(size * 4);
	});
});
