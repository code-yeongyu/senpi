import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serializeForEstimate } from "../../../src/core/compaction/estimate-cache-key.ts";
import { estimateTokens } from "../../../src/core/compaction/index.ts";
import {
	boundSummarizationInput,
	cjkExtraChars,
	estimateTotalTokens,
	pruneOldMessagesToBudget,
	summarizationHistoryBudget,
} from "../../../src/core/compaction/overflow-retry.ts";

/**
 * senpi#9336: `pruneOldMessagesToBudget` used to validate its per-message estimate cache by
 * re-serializing every provider-visible payload to JSON (copying multi-megabyte base64 image
 * data on every pass) and removed old tool groups by rescanning and filtering the whole
 * history per removed pair. These tests bound work in message visits and serialized bytes
 * instead of timing a loaded CI runner.
 */

function imageBlock(chars: number): { type: "image"; data: string; mimeType: string } {
	return { type: "image", data: "QUJD".repeat(Math.ceil(chars / 4)).slice(0, chars), mimeType: "image/png" };
}

function toolPair(step: number, imageChars = 0): AgentMessage[] {
	const id = `call-${step}`;
	const toolResult: AgentMessage = {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text: `output ${step}` }, ...(imageChars > 0 ? [imageBlock(imageChars)] : [])],
		isError: false,
		timestamp: step * 2 + 2,
	};
	return [
		fauxAssistantMessage(
			[{ type: "text", text: `step ${step}` }, fauxToolCall("read", { path: `file-${step}.log` }, { id })],
			{ stopReason: "toolUse", timestamp: step * 2 + 1 },
		),
		toolResult,
	];
}

/** The wire estimate as it was computed before senpi#9336: base plus CJK over serialized JSON. */
function referenceWireTokens(message: AgentMessage): number {
	const serialized = serializeForEstimate(message);
	const base = estimateTokens(message);
	return serialized === undefined ? base : base + Math.ceil(cjkExtraChars(serialized) / 4);
}

function withRoleVisits(message: AgentMessage, visits: { count: number }): AgentMessage {
	const role = message.role;
	Object.defineProperty(message, "role", {
		enumerable: true,
		configurable: true,
		get() {
			visits.count++;
			return role;
		},
	});
	return message;
}

describe("senpi#9336 summarization pruning avoids JSON re-serialization and quadratic removal", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("bounds a base64-image history without serializing message payloads", () => {
		// Given 40 turns whose tool results each carry 256 KiB of base64 image data.
		const imageChars = 256 * 1024;
		const messages: AgentMessage[] = [{ role: "user", content: "Summarize the session", timestamp: 0 }];
		for (let step = 0; step < 40; step++) messages.push(...toolPair(step, imageChars));
		messages.push({ role: "user", content: "What changed?", timestamp: 10_000 });
		messages.push(fauxAssistantMessage("done", { timestamp: 10_001 }));

		const stringify = JSON.stringify;
		let serializedChars = 0;
		vi.spyOn(JSON, "stringify").mockImplementation((value, replacer, space) => {
			const serialized = stringify(value, replacer, space);
			if (typeof serialized === "string") serializedChars += serialized.length;
			return serialized;
		});

		// When the summarization input is bounded to a 60k window.
		const contextWindow = 60_000;
		const bounded = boundSummarizationInput(messages, contextWindow, 4_000);

		// Then it prunes to the budget without copying the image payloads through JSON (> 20 MB before).
		expect(bounded.length).toBeLessThan(messages.length);
		expect(estimateTotalTokens(bounded)).toBeLessThanOrEqual(summarizationHistoryBudget(contextWindow, 4_000));
		expect(bounded.at(-1)).toBe(messages.at(-1));
		expect(serializedChars).toBeLessThan(512 * 1024);

		const callIds = new Set<string>();
		const resultIds = new Set<string>();
		for (const message of bounded) {
			if (message.role === "assistant")
				for (const block of message.content) if (block.type === "toolCall") callIds.add(block.id);
			if (message.role === "toolResult") resultIds.add(message.toolCallId);
		}
		expect([...resultIds].sort()).toEqual([...callIds].sort());
	});

	it("removes many old tool groups with linear message visits", () => {
		// Given 80 old tool groups interleaved with plain custom entries and a final user request.
		const visits = { count: 0 };
		const messages: AgentMessage[] = [];
		for (let step = 0; step < 80; step++) {
			for (let plain = 0; plain < 3; plain++) {
				const note: AgentMessage = {
					role: "custom",
					customType: "note",
					content: "plain note",
					display: false,
					timestamp: step * 10 + plain,
				} as AgentMessage;
				messages.push(withRoleVisits(note, visits));
			}
			for (const message of toolPair(step, 16)) messages.push(withRoleVisits(message, visits));
		}
		const latest: AgentMessage = { role: "user", content: "latest request", timestamp: 99_999 };
		messages.push(withRoleVisits(latest, visits));

		// When pruning removes most of the old tool groups.
		const budget = 30_000;
		const kept = pruneOldMessagesToBudget(messages, budget);

		// Then every message is visited a bounded number of times (previously O(pairs x history)).
		expect(visits.count).toBeLessThan(15 * messages.length);
		expect(kept.length).toBeLessThan(messages.length);
		expect(kept.at(-1)).toBe(latest);
		expect(estimateTotalTokens(kept)).toBeLessThanOrEqual(budget);

		// And no kept tool call lost its result.
		const callIds = new Set<string>();
		for (const message of kept) {
			if (message.role === "assistant")
				for (const block of message.content) if (block.type === "toolCall") callIds.add(block.id);
		}
		for (const message of kept) {
			if (message.role === "toolResult") expect(callIds.has(message.toolCallId)).toBe(true);
		}
	});

	it("keeps the exact oldest-tool-group-then-prefix pruning result", () => {
		const messages: AgentMessage[] = [
			{ role: "user", content: "old setup", timestamp: 0 },
			fauxAssistantMessage([fauxToolCall("read", { path: "f1" }, { id: "call-1" })], {
				stopReason: "toolUse",
				timestamp: 1,
			}),
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: "result one" }],
				isError: false,
				timestamp: 2,
			},
			fauxAssistantMessage("old explanation", { timestamp: 3 }),
			{ role: "user", content: "older follow-up", timestamp: 4 },
			fauxAssistantMessage([fauxToolCall("read", { path: "f2" }, { id: "call-2" })], {
				stopReason: "toolUse",
				timestamp: 5,
			}),
			{
				role: "toolResult",
				toolCallId: "call-2",
				toolName: "read",
				content: [{ type: "text", text: "result two" }],
				isError: false,
				timestamp: 6,
			},
			{ role: "user", content: "latest request", timestamp: 7 },
		];
		const label = (message: AgentMessage): string => {
			if (message.role === "user") return `user:${message.content}`;
			if (message.role === "assistant") {
				const block = message.content[0];
				return block?.type === "toolCall"
					? `assistant-tool:${block.id}`
					: `assistant:${block?.type === "text" ? block.text : block?.type}`;
			}
			return message.role === "toolResult" ? `tool:${message.toolCallId}` : message.role;
		};

		expect(estimateTotalTokens(messages)).toBe(31);
		expect(pruneOldMessagesToBudget(messages, 31)).toBe(messages);
		expect(pruneOldMessagesToBudget(messages, 10).map(label)).toEqual([
			"user:older follow-up",
			"user:latest request",
		]);
		expect(pruneOldMessagesToBudget(messages, 0).map(label)).toEqual(["user:latest request"]);
	});

	it("keeps the wire estimate identical to the serialized reference for every provider-visible field", () => {
		// Given every message shape, including CJK text, CJK tool arguments, base64 images, and non-wire details.
		const cjk = "한글 漢字 テスト";
		const examples: AgentMessage[] = [
			{ role: "user", content: `plain ${cjk}`, timestamp: 1 },
			{ role: "user", content: [{ type: "text", text: cjk }, imageBlock(16_384)], timestamp: 2 },
			fauxAssistantMessage(
				[
					{ type: "thinking", thinking: cjk },
					{ type: "text", text: "answer" },
					fauxToolCall("read", { path: "/tmp/한글.md", nested: { values: [1, 2, { label: cjk }] } }, { id: "c1" }),
				],
				{ stopReason: "toolUse", timestamp: 3 },
			),
			{
				role: "toolResult",
				toolCallId: "c1",
				toolName: "read",
				content: [{ type: "text", text: cjk }, imageBlock(32_768)],
				details: { preview: cjk.repeat(1_000) },
				isError: false,
				timestamp: 4,
			},
			{ role: "custom", customType: "note", content: cjk, display: false, timestamp: 5 } as AgentMessage,
			{
				role: "bashExecution",
				command: `echo ${cjk}`,
				output: cjk,
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 6,
			} as AgentMessage,
			{ role: "branchSummary", summary: cjk, fromId: null, timestamp: 7 } as AgentMessage,
			{ role: "compactionSummary", summary: cjk, tokensBefore: 10, timestamp: 8 } as AgentMessage,
			{
				role: "system",
				content: cjk,
				sections: { rules: cjk },
				toolsAdded: [{ name: "도구", description: cjk }],
				timestamp: 9,
			} as unknown as AgentMessage,
			{ role: "configurationUpdate", effort: "high", content: [], timestamp: 10 } as AgentMessage,
		];

		// When each message is estimated.
		// Then the structural scan matches the serialized reference exactly.
		for (const message of examples) {
			expect(estimateTotalTokens([message])).toBe(referenceWireTokens(message));
		}

		// And same-length in-place edits invalidate the snapshot cache.
		const mutable: AgentMessage = { role: "user", content: "word ".repeat(800), timestamp: 11 };
		const before = estimateTotalTokens([mutable]);
		mutable.content = "한".repeat(4_000);
		expect(estimateTotalTokens([mutable])).toBe(referenceWireTokens(mutable));
		expect(estimateTotalTokens([mutable])).toBeGreaterThan(before);

		const assistant = fauxAssistantMessage([fauxToolCall("read", { path: "/a", offset: 7 }, { id: "cn" })], {
			stopReason: "toolUse",
			timestamp: 12,
		});
		estimateTotalTokens([assistant]);
		const call = assistant.content[0];
		if (call?.type !== "toolCall") throw new Error("expected a tool call");
		call.arguments = { path: "/a", offset: 7_000_000_000 };
		expect(estimateTotalTokens([assistant])).toBe(referenceWireTokens(assistant));
	});

	it("scopes image data opt-out to message content blocks, not tool arguments or system tools", () => {
		// Given a tool call whose arguments carry an object shaped like an image block with CJK data.
		const nested = fauxAssistantMessage(
			[fauxToolCall("read", { type: "image", data: cjkText() }, { id: "nested" })],
			{
				stopReason: "toolUse",
				timestamp: 1,
			},
		);
		expect(estimateTotalTokens([nested])).toBe(referenceWireTokens(nested));

		// When its data is mutated in place, the snapshot must not treat it as an opaque image block.
		const before = estimateTotalTokens([nested]);
		const nestedCall = nested.content[0];
		if (nestedCall?.type !== "toolCall") throw new Error("expected a tool call");
		nestedCall.arguments = { type: "image", data: "x".repeat(400_000) };
		expect(estimateTotalTokens([nested])).toBe(referenceWireTokens(nested));
		expect(estimateTotalTokens([nested])).toBeGreaterThan(before);

		// And system.toolsAdded keeps its ordinary CJK/digest treatment as well.
		const system = {
			role: "system",
			content: "rules",
			toolsAdded: [{ name: "tool", description: cjkText(), parameters: { type: "image", data: cjkText() } }],
			timestamp: 2,
		} as unknown as AgentMessage;
		expect(estimateTotalTokens([system])).toBe(referenceWireTokens(system));
	});

	it("skips undefined-valued object properties like JSON.stringify", () => {
		const withUndefinedKey = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "undef",
					name: "read",
					arguments: { 한글키: undefined, note: "ok" },
				},
			],
			api: "faux",
			provider: "faux",
			model: "faux",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		} as unknown as AgentMessage;
		expect(estimateTotalTokens([withUndefinedKey])).toBe(referenceWireTokens(withUndefinedKey));
	});

	it("re-estimates when a lone surrogate is swapped for U+FFFD under Bun's text digests", () => {
		const assistant = fauxAssistantMessage([fauxToolCall("read", { x: "\ud800".repeat(100) }, { id: "ls" })], {
			stopReason: "toolUse",
			timestamp: 1,
		});
		const before = estimateTotalTokens([assistant]);
		expect(before).toBe(referenceWireTokens(assistant));
		const call = assistant.content[0];
		if (call?.type !== "toolCall") throw new Error("expected a tool call");
		call.arguments = { x: "\ufffd".repeat(100) };
		expect(estimateTotalTokens([assistant])).toBe(referenceWireTokens(assistant));
		expect(estimateTotalTokens([assistant])).not.toBe(before);

		// Bun's UTF-8 string hashes map lone surrogates to U+FFFD; run the same swap under bun
		// so the digest branch (inactive under Node's vitest process) is pinned too.
		const script = `
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { estimateTotalTokens } from "./packages/coding-agent/src/core/compaction/overflow-retry.ts";
const message = fauxAssistantMessage([fauxToolCall("read", { x: "\\ud800".repeat(100) }, { id: "ls" })], { stopReason: "toolUse", timestamp: 1 });
const before = estimateTotalTokens([message]);
const call = message.content[0];
call.arguments = { x: "\\ufffd".repeat(100) };
const after = estimateTotalTokens([message]);
process.stdout.write(JSON.stringify({ before, after, hash: typeof Bun.hash?.xxHash3 }));
`;
		const run = spawnSync("bun", ["-e", script], {
			cwd: fileURLToPath(new URL("../../../../../", import.meta.url)),
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(run.status, run.stderr).toBe(0);
		const result = JSON.parse(run.stdout) as { before: number; after: number; hash: string };
		expect(result.hash).toBe("function");
		expect(result.before).toBe(before);
		expect(result.after).toBe(estimateTotalTokens([assistant]));
		expect(result.after).not.toBe(result.before);
	});
});

function cjkText(): string {
	return "한글 漢字 テスト";
}
