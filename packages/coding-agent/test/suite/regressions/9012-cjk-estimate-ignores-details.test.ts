import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, test } from "vitest";
import { estimateTokens, findCutPoint } from "../../../src/core/compaction/compaction.ts";
import { estimateTotalTokens } from "../../../src/core/compaction/overflow-retry.ts";
import { messageEdited } from "../../../src/core/message-facts.ts";
import { createCompactionSummaryMessage, createCustomMessage } from "../../../src/core/messages.ts";
import type { SessionEntry } from "../../../src/core/session-manager.ts";

describe("senpi#9012: CJK wire token estimate ignores non-wire details metadata", () => {
	test("toolResult.details with CJK previews adds zero tokens to estimateTotalTokens", () => {
		const base: AgentMessage = {
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "eval",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 1,
		};
		const withDetails: AgentMessage = {
			...base,
			details: {
				statusEvents: [{ op: "read", preview: "中".repeat(100_000) }],
				cells: [{ statusEvents: [{ preview: "한글".repeat(50_000) }] }],
			},
		};

		expect(estimateTotalTokens([withDetails]) - estimateTotalTokens([base])).toBe(0);
		expect(estimateTokens(withDetails)).toBe(estimateTokens(base));
	});

	test("custom and compactionSummary details with CJK add zero tokens to estimateTotalTokens", () => {
		const customPlain = createCustomMessage("note", "ok", true, undefined, "2026-12-19T00:00:00Z");
		const customWithDetails = createCustomMessage(
			"note",
			"ok",
			true,
			{ uiPreview: "日本語".repeat(20_000) },
			"2026-12-19T00:00:00Z",
		);
		expect(estimateTotalTokens([customWithDetails]) - estimateTotalTokens([customPlain])).toBe(0);

		const summaryPlain = createCompactionSummaryMessage("done", 1000, "2026-12-19T00:00:00Z", undefined);
		const summaryWithDetails = createCompactionSummaryMessage("done", 1000, "2026-12-19T00:00:00Z", {
			readFiles: [`/tmp/${"문서".repeat(10_000)}.md`],
		});
		expect(estimateTotalTokens([summaryWithDetails]) - estimateTotalTokens([summaryPlain])).toBe(0);
	});

	test("provider-visible CJK in content, toolCall arguments, and in-place mutations are still counted", () => {
		const cjkRun = "中".repeat(400);
		const asciiRun = "a".repeat(400);

		const toolCjk: AgentMessage = {
			role: "toolResult",
			toolCallId: "call_2",
			toolName: "read",
			content: [{ type: "text", text: cjkRun }],
			isError: false,
			timestamp: 2,
		};
		const toolAscii: AgentMessage = {
			...toolCjk,
			content: [{ type: "text", text: asciiRun }],
		};
		expect(estimateTotalTokens([toolCjk]) - estimateTotalTokens([toolAscii])).toBe(200);

		const mutable: AgentMessage = {
			role: "toolResult",
			toolCallId: "call_3",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			details: { preview: "中".repeat(10_000) },
			isError: false,
			timestamp: 3,
		};
		const before = estimateTotalTokens([mutable]);
		mutable.content = [{ type: "text", text: cjkRun }];
		messageEdited(mutable);
		const after = estimateTotalTokens([mutable]);
		expect(after).toBeGreaterThan(before + 200);
	});

	test("findCutPoint keep-budget ignores CJK text inside toolResult.details", () => {
		const mkEntries = (details?: { statusEvents: Array<{ preview: string }> }): SessionEntry[] => [
			{
				type: "message",
				id: "e1",
				parentId: null,
				timestamp: "2026-12-19T00:00:01Z",
				message: { role: "user", content: "first", timestamp: 1 },
			},
			{
				type: "message",
				id: "e2",
				parentId: "e1",
				timestamp: "2026-12-19T00:00:02Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "c1", name: "eval", arguments: {} }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-5",
					usage: {
						input: 10,
						output: 10,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 20,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "e3",
				parentId: "e2",
				timestamp: "2026-12-19T00:00:03Z",
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "eval",
					content: [{ type: "text", text: "ok" }],
					details,
					isError: false,
					timestamp: 3,
				},
			},
			{
				type: "message",
				id: "e4",
				parentId: "e3",
				timestamp: "2026-12-19T00:00:04Z",
				message: { role: "user", content: "second", timestamp: 4 },
			},
		];

		const plainCut = findCutPoint(mkEntries(undefined), 0, 4, 200);
		const detailsCut = findCutPoint(mkEntries({ statusEvents: [{ preview: "한글".repeat(10_000) }] }), 0, 4, 200);
		expect(detailsCut.firstKeptEntryIndex).toBe(plainCut.firstKeptEntryIndex);
	});
});
