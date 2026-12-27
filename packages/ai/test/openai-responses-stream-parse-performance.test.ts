import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { describe, expect, it } from "vitest";
import { processResponsesStream } from "../src/api/openai-responses-shared.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { parseStreamingJson, StreamingJsonAccumulator } from "../src/utils/json-parse.ts";

function createOutput(model: Model<"openai-responses">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

function createModel(): Model<"openai-responses"> {
	return {
		id: "gpt-5-mini",
		name: "GPT-5 Mini",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
	};
}

async function* createLongStringEvents(value: string): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		output_index: 0,
		item: {
			type: "function_call",
			id: "fc_perf",
			call_id: "call_perf",
			name: "echo",
			arguments: "",
		},
	} as ResponseStreamEvent;

	const json = JSON.stringify({ input: value });
	const fragmentCount = 1000;
	const fragmentSize = Math.ceil(json.length / fragmentCount);
	for (let offset = 0; offset < json.length; offset += fragmentSize) {
		yield {
			type: "response.function_call_arguments.delta",
			output_index: 0,
			delta: json.slice(offset, offset + fragmentSize),
		} as ResponseStreamEvent;
	}
	yield {
		type: "response.function_call_arguments.done",
		output_index: 0,
		arguments: json,
	} as ResponseStreamEvent;
	yield {
		type: "response.output_item.done",
		output_index: 0,
		item: {
			type: "function_call",
			id: "fc_perf",
			call_id: "call_perf",
			name: "echo",
			arguments: json,
		},
	} as ResponseStreamEvent;
	yield {
		type: "response.completed",
		sequence_number: 2,
		response: { id: "resp_perf", status: "completed" },
	} as ResponseStreamEvent;
}

async function* createInterleavedFunctionCallEvents(): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		output_index: 0,
		item: {
			type: "function_call",
			id: "fc_a",
			call_id: "call_a",
			name: "echo",
			arguments: "",
		},
	} as ResponseStreamEvent;
	yield {
		type: "response.output_item.added",
		output_index: 1,
		item: {
			type: "function_call",
			id: "fc_b",
			call_id: "call_b",
			name: "echo",
			arguments: "",
		},
	} as ResponseStreamEvent;
	for (const [output_index, delta] of [
		[0, '{"input":"a'] as const,
		[1, '{"input":"b'] as const,
		[0, '0"}'] as const,
		[1, '1"}'] as const,
	]) {
		yield {
			type: "response.function_call_arguments.delta",
			output_index,
			delta,
		} as ResponseStreamEvent;
	}
	for (const [output_index, id, call_id, input] of [
		[0, "fc_a", "call_a", "a0"] as const,
		[1, "fc_b", "call_b", "b1"] as const,
	]) {
		const argumentsJson = JSON.stringify({ input });
		yield {
			type: "response.output_item.done",
			output_index,
			item: {
				type: "function_call",
				id,
				call_id,
				name: "echo",
				arguments: argumentsJson,
			},
		} as ResponseStreamEvent;
	}
	yield {
		type: "response.completed",
		sequence_number: 2,
		response: { id: "resp_interleaved", status: "completed" },
	} as ResponseStreamEvent;
}

describe("OpenAI Responses streaming argument parsing", () => {
	it("keeps long plain string parsing bounded while preserving the final tool call", async () => {
		const model = createModel();
		const value = "x".repeat(8000);
		const json = JSON.stringify({ input: value });
		const fragmentCount = 1000;
		const fragmentSize = Math.ceil(json.length / fragmentCount);
		const deltas: string[] = [];
		for (let offset = 0; offset < json.length; offset += fragmentSize) {
			deltas.push(json.slice(offset, offset + fragmentSize));
		}
		const output = createOutput(model);

		await processResponsesStream(createLongStringEvents(value), output, new AssistantMessageEventStream(), model);

		let oldRaw = "";
		for (const delta of deltas) oldRaw += delta;
		const oldParseInputUnits = deltas.reduce((total, _delta, index) => {
			return total + deltas.slice(0, index + 1).reduce((size, part) => size + part.length, 0);
		}, 0);
		const accumulator = new StreamingJsonAccumulator<{ input: string }>();
		let parsed: { input: string } = { input: "" };
		for (const delta of deltas) parsed = accumulator.append(delta);
		expect(oldRaw).toBe(json);
		expect(oldParseInputUnits).toBeGreaterThan(value.length * 400);
		expect(accumulator.raw.length).toBe(json.length);
		expect(accumulator.raw.length).toBeLessThanOrEqual(value.length * 16);
		expect(parsed).toEqual({ input: value });
		expect(parseStreamingJson(oldRaw)).toEqual(parsed);
		expect(output.content).toEqual([
			{
				type: "toolCall",
				id: "call_perf|fc_perf",
				name: "echo",
				arguments: { input: value },
			},
		]);
	});

	it("keeps interleaved tool-call slots isolated", async () => {
		const model = createModel();
		const output = createOutput(model);

		await processResponsesStream(
			createInterleavedFunctionCallEvents(),
			output,
			new AssistantMessageEventStream(),
			model,
		);

		expect(output.content).toEqual([
			{ type: "toolCall", id: "call_a|fc_a", name: "echo", arguments: { input: "a0" } },
			{ type: "toolCall", id: "call_b|fc_b", name: "echo", arguments: { input: "b1" } },
		]);
	});
});
