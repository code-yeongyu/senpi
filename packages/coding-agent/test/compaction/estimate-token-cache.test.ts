import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { estimateProjectedContextTokens, estimateTokens } from "../../src/core/compaction/index.ts";
import { estimateTotalTokens } from "../../src/core/compaction/overflow-retry.ts";
import { messageEdited } from "../../src/core/message-facts.ts";
import { estimateTokens as extensionEstimateTokens } from "../../src/index.ts";
import { buildSessionProjection } from "../../src/core/session-manager.ts";
import { ResidentStringStore } from "../../src/core/session-resident-store.ts";

function textMessage(text: string): AgentMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function prose(chars: number): string {
	return "lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(Math.ceil(chars / 57)).slice(0, chars);
}

function firstBlock(message: AgentMessage): { text: string } {
	if (message.role !== "user" || typeof message.content === "string") throw new Error("expected block content");
	const block = message.content[0];
	if (block?.type !== "text") throw new Error("expected a text block");
	return block;
}

function cjk(chars: number): string {
	return "\u6f22\u5b57".repeat(Math.ceil(chars / 2)).slice(0, chars);
}

// An in-place edit is declared where it is made, and the next estimate reads the message again (senpi#9703).
describe("per-message token estimate (senpi#2525)", () => {
	it("returns the same estimate for an unchanged message, and for a fresh equal copy", () => {
		const message = fauxAssistantMessage(
			[fauxToolCall("read", { path: "/src/a.ts", content: prose(400) }, { id: "call-1" })],
			{ stopReason: "toolUse" },
		);

		const first = estimateTokens(message);

		expect(estimateTokens(message)).toBe(first);
		expect(estimateTokens(structuredClone(message))).toBe(first);
		expect(estimateTotalTokens([message])).toBe(estimateTotalTokens([message]));
	});

	it("re-estimates when a block's text is swapped in place for a different length", () => {
		const message = textMessage(prose(4000));
		expect(estimateTokens(message)).toBe(1000);

		firstBlock(message).text = prose(1000);
		messageEdited(message);

		expect(estimateTokens(message)).toBe(250);
	});

	it("re-estimates a same-length swap whose first and last characters match (review M2)", () => {
		const plain = `a${"x ".repeat(511)}b`;
		const base64Run = `a${"QUJD".repeat(255)}ABb`;
		expect(base64Run.length).toBe(plain.length);
		const message = textMessage(plain);
		const plainEstimate = estimateTokens(message);

		firstBlock(message).text = base64Run;
		messageEdited(message);

		expect(estimateTokens(message)).toBe(estimateTokens(textMessage(base64Run)));
		expect(estimateTokens(message)).not.toBe(plainEstimate);
	});

	it("re-estimates when a numeric tool argument changes in place (review M2)", () => {
		const message = fauxAssistantMessage([fauxToolCall("read", { path: "/a", offset: 7 }, { id: "call-n" })], {
			stopReason: "toolUse",
		});
		estimateTokens(message);
		const call = message.content[0];
		if (call?.type !== "toolCall") throw new Error("expected a tool call");

		call.arguments = { ...call.arguments, offset: 7_000_000_000 };
		messageEdited(message);

		expect(estimateTokens(message)).toBe(estimateTokens(structuredClone(message)));
	});

	it("the wire estimate re-estimates after an in-place change (review M3)", () => {
		const message = textMessage(prose(4000));
		const before = estimateTotalTokens([message]);

		firstBlock(message).text = cjk(4000);
		messageEdited(message);

		expect(estimateTotalTokens([message])).toBe(estimateTotalTokens([textMessage(cjk(4000))]));
		expect(estimateTotalTokens([message])).toBeGreaterThan(before);
	});

	it("estimates correctly after the idle release swaps in a tokenized copy and hydrates it in place", () => {
		const store = new ResidentStringStore();
		const message = textMessage(prose(40_000));
		const baseline = estimateTokens(message);
		expect(baseline).toBe(10_000);

		if (message.role !== "user") throw new Error("expected a user message");
		message.content = store.externalizeCopy(message.content);
		messageEdited(message);
		const tokenized = estimateTokens(message);
		expect(tokenized).toBeLessThan(baseline);

		store.materializeInPlace([message]);
		expect(estimateTokens(message)).toBe(baseline);
	});

	it("prices released strings of an edited context by what they stand for", () => {
		const store = new ResidentStringStore();
		const message = textMessage(prose(40_000));
		if (message.role !== "user") throw new Error("expected a user message");
		message.content = store.externalizeCopy(message.content);
		const projection = { ...buildSessionProjection([], null), messages: [message] };

		const estimate = estimateProjectedContextTokens(projection, [], undefined, (text) => store.stringMetrics(text));

		expect(estimate.tokens).toBe(10_000);
	});

	it("lets an extension edit its own message between two estimates without declaring it", () => {
		const message = textMessage(prose(4000));
		expect(extensionEstimateTokens(message)).toBe(1000);

		firstBlock(message).text = prose(2000);

		expect(extensionEstimateTokens(message)).toBe(500);
	});
});
