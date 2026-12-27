import * as partialJson from "partial-json";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendAnthropicToolCallArguments } from "../src/api/anthropic-messages.ts";
import { appendBedrockToolCallArguments } from "../src/api/bedrock-converse-stream.ts";
import { appendCursorToolCallArguments, type ToolCallState } from "../src/api/cursor-agent.ts";
import type { ToolCall } from "../src/types.ts";
import {
	kStreamingBlockIndex,
	kStreamingBlockKind,
	kStreamingEnvelopeId,
	kStreamingJsonAccumulator,
	kStreamingPartialJson,
} from "../src/utils/block-symbols.ts";
import { parseStreamingJson, StreamingJsonAccumulator } from "../src/utils/json-parse.ts";

function splitIntoDeltas(json: string, count: number): string[] {
	const step = Math.max(1, Math.ceil(json.length / count));
	const result: string[] = [];
	for (let offset = 0; offset < json.length; offset += step) {
		result.push(json.slice(offset, offset + step));
	}
	return result;
}

function anthropicBlock(): Parameters<typeof appendAnthropicToolCallArguments>[0] {
	return {
		type: "toolCall",
		id: "anthropic",
		name: "edit",
		arguments: {},
		partialJson: "",
		argumentParser: new StreamingJsonAccumulator<ToolCall["arguments"]>(),
	};
}

function bedrockBlock(): ToolCall & {
	partialJson?: string;
	argumentParser?: StreamingJsonAccumulator<ToolCall["arguments"]>;
} {
	return {
		type: "toolCall",
		id: "bedrock",
		name: "edit",
		arguments: {},
		partialJson: "",
		argumentParser: new StreamingJsonAccumulator<ToolCall["arguments"]>(),
	};
}

function cursorBlock(): ToolCallState {
	return {
		type: "toolCall",
		id: "cursor",
		name: "edit",
		arguments: {},
		[kStreamingBlockIndex]: 0,
		[kStreamingPartialJson]: "",
		[kStreamingJsonAccumulator]: new StreamingJsonAccumulator<ToolCall["arguments"]>(),
		[kStreamingBlockKind]: "mcp",
		[kStreamingEnvelopeId]: "cursor-envelope",
	};
}

describe("streaming tool-call argument accumulators", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps total parsed characters linear (<= 2 * len) for plain, escaped-code, and multi-key edit payloads across Anthropic, Bedrock, and Cursor", () => {
		const shapes: ReadonlyArray<readonly [string, string]> = [
			["escaped-code", JSON.stringify({ content: 'const x = "hi";\n'.repeat(1024) })],
			[
				"edit-multi-key",
				JSON.stringify({
					path: "packages/ai/src/utils/json-parse.ts",
					oldText: "function oldLine() {\n\treturn 1;\n}\n".repeat(256),
					newText: "function newLine() {\n\treturn 2;\n}\n".repeat(256),
				}),
			],
			["plain", JSON.stringify({ input: "x".repeat(16_384) })],
		];

		const origPartialParse = partialJson.parse;
		let partialParseChars = 0;
		vi.spyOn(partialJson, "parse").mockImplementation((input: string, allow?: number) => {
			partialParseChars += input.length;
			return origPartialParse(input, allow);
		});

		for (const [shapeName, payload] of shapes) {
			const deltas = splitIntoDeltas(payload, 500);
			const expected = JSON.parse(payload);

			const providers: ReadonlyArray<{
				readonly name: string;
				readonly run: () => {
					readonly parsed: ToolCall["arguments"];
					readonly raw: string;
					readonly acc: StreamingJsonAccumulator<ToolCall["arguments"]>;
				};
			}> = [
				{
					name: "Anthropic",
					run: () => {
						const block = anthropicBlock();
						for (const delta of deltas) appendAnthropicToolCallArguments(block, delta);
						return { parsed: block.arguments, raw: block.partialJson, acc: block.argumentParser };
					},
				},
				{
					name: "Bedrock",
					run: () => {
						const block = bedrockBlock();
						for (const delta of deltas) appendBedrockToolCallArguments(block, delta);
						if (block.argumentParser === undefined) throw new Error("Missing Bedrock argumentParser");
						return { parsed: block.arguments, raw: block.partialJson ?? "", acc: block.argumentParser };
					},
				},
				{
					name: "Cursor",
					run: () => {
						const block = cursorBlock();
						for (const delta of deltas) appendCursorToolCallArguments(block, delta);
						const acc = block[kStreamingJsonAccumulator];
						if (acc === undefined) throw new Error("Missing Cursor argumentParser");
						return { parsed: block.arguments, raw: block[kStreamingPartialJson] ?? "", acc };
					},
				},
			];

			const collected: Array<{
				readonly label: string;
				readonly acc: StreamingJsonAccumulator<ToolCall["arguments"]>;
			}> = [];
			for (const provider of providers) {
				partialParseChars = 0;
				const { parsed, raw, acc } = provider.run();
				const label = `${provider.name}/${shapeName}`;
				expect(raw, label).toBe(payload);
				expect(parsed, label).toEqual(expected);
				// Non-vacuous linearity gate: chars handed to partial-json fallback must stay <= 2 * payload.length
				expect(partialParseChars, `${label} partial-json chars`).toBeLessThanOrEqual(payload.length * 2);
				collected.push({ label, acc });
			}
			for (const { label, acc } of collected) {
				expect(acc.stats.scannedChars, `${label} scannedChars`).toBeLessThanOrEqual(payload.length * 2);
				expect(acc.stats.fallbackCalls, `${label} fallbackCalls`).toBe(0);
			}
		}
	});

	it("preserves exact final JSON.parse parity for escapes, empty args, and non-string fields", () => {
		const values = [
			JSON.stringify({ input: 'line\\"quote\nnext' }),
			"{}",
			JSON.stringify({ count: 42, enabled: true, nested: { ok: null } }),
		];
		for (const json of values) {
			const expected = parseStreamingJson(json);
			const deltas = splitIntoDeltas(json, 12);

			const a = anthropicBlock();
			for (const delta of deltas) appendAnthropicToolCallArguments(a, delta);
			expect(a.arguments, "Anthropic").toEqual(expected);

			const b = bedrockBlock();
			for (const delta of deltas) appendBedrockToolCallArguments(b, delta);
			expect(b.arguments, "Bedrock").toEqual(expected);

			const c = cursorBlock();
			for (const delta of deltas) appendCursorToolCallArguments(c, delta);
			expect(c.arguments, "Cursor").toEqual(expected);
		}
	});
});
