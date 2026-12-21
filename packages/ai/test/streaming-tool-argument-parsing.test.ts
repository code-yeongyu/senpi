import { describe, expect, it } from "vitest";
import { appendAnthropicToolCallArguments } from "../src/api/anthropic-messages.ts";
import { appendBedrockToolCallArguments } from "../src/api/bedrock-converse-stream.ts";
import { appendCursorToolCallArguments, type ToolCallState } from "../src/api/cursor-agent.ts";
import {
	kStreamingBlockIndex,
	kStreamingBlockKind,
	kStreamingEnvelopeId,
	kStreamingJsonAccumulator,
	kStreamingPartialJson,
} from "../src/utils/block-symbols.ts";
import { parseStreamingJson, StreamingJsonAccumulator } from "../src/utils/json-parse.ts";
import type { ToolCall } from "../src/types.ts";

const chunks = (json: string): string[] => {
	const result: string[] = [];
	for (let offset = 0; offset < json.length; offset += 7) result.push(json.slice(offset, offset + 7));
	return result;
};

function anthropicBlock(): Parameters<typeof appendAnthropicToolCallArguments>[0] {
	return {
		type: "toolCall",
		id: "anthropic",
		name: "echo",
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
		name: "echo",
		arguments: {},
		partialJson: "",
		argumentParser: new StreamingJsonAccumulator<ToolCall["arguments"]>(),
	};
}

function cursorBlock(): ToolCallState {
	return {
		type: "toolCall",
		id: "cursor",
		name: "echo",
		arguments: {},
		[kStreamingBlockIndex]: 0,
		[kStreamingPartialJson]: "",
		[kStreamingJsonAccumulator]: new StreamingJsonAccumulator<ToolCall["arguments"]>(),
		[kStreamingBlockKind]: "mcp",
		[kStreamingEnvelopeId]: "cursor-envelope",
	};
}

describe("streaming tool-call argument accumulators", () => {
	it("keeps Anthropic, Bedrock, and Cursor parse volume linear for plain strings", () => {
		const json = JSON.stringify({ input: "x".repeat(8192) });
		const deltas = chunks(json);
		const oldFullBufferParseUnits = deltas.reduce(
			(total, _delta, index) => total + deltas.slice(0, index + 1).reduce((size, part) => size + part.length, 0),
			0,
		);
		const cases = [
			[
				"Anthropic",
				anthropicBlock(),
				(block: ReturnType<typeof anthropicBlock>, delta: string) => appendAnthropicToolCallArguments(block, delta),
			],
			[
				"Bedrock",
				bedrockBlock(),
				(block: ReturnType<typeof bedrockBlock>, delta: string) => appendBedrockToolCallArguments(block, delta),
			],
			[
				"Cursor",
				cursorBlock(),
				(block: ToolCallState, delta: string) => appendCursorToolCallArguments(block, delta),
			],
		] as const;
		for (const [name, block, append] of cases) {
			for (const delta of deltas) append(block as never, delta);
			const parsed = block.arguments;
			const raw =
				name === "Cursor"
					? ((block as ToolCallState)[kStreamingPartialJson] ?? "")
					: ((block as { partialJson?: string }).partialJson ?? "");
			expect(raw, name).toBe(json);
			expect(parsed, name).toEqual({ input: "x".repeat(8192) });
			expect(parsed, name).toEqual(parseStreamingJson(raw));
			expect(raw.length).toBe(json.length);
			expect(raw.length).toBeLessThan(oldFullBufferParseUnits / 100);
		}
	});

	it("preserves exact final JSON.parse parity for escapes, empty args, and non-string fields", () => {
		const values = [
			JSON.stringify({ input: 'line\\"quote\nnext' }),
			"{}",
			JSON.stringify({ count: 42, enabled: true, nested: { ok: null } }),
		];
		const cases = [
			["Anthropic", anthropicBlock, appendAnthropicToolCallArguments],
			["Bedrock", bedrockBlock, appendBedrockToolCallArguments],
			["Cursor", cursorBlock, appendCursorToolCallArguments],
		] as const;
		for (const json of values) {
			const expected = parseStreamingJson(json);
			for (const [name, create, append] of cases) {
				const block = create();
				for (const delta of chunks(json)) append(block as never, delta);
				expect(block.arguments, name).toEqual(expected);
			}
		}
	});
});
