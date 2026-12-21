import { performance } from "node:perf_hooks";
import { appendAnthropicToolCallArguments } from "../src/api/anthropic-messages.ts";
import { appendBedrockToolCallArguments } from "../src/api/bedrock-converse-stream.ts";
import { appendCursorToolCallArguments, type ToolCallState } from "../src/api/cursor-agent.ts";
import { kStreamingBlockIndex, kStreamingBlockKind, kStreamingEnvelopeId, kStreamingJsonAccumulator, kStreamingPartialJson } from "../src/utils/block-symbols.ts";
import { parseStreamingJson, StreamingJsonAccumulator } from "../src/utils/json-parse.ts";
import type { ToolCall } from "../src/types.ts";

const payloadBytes = Number(process.argv[2] || 512 * 1024);
const deltaCount = Number(process.argv[3] || 1000);
const json = JSON.stringify({ input: "x".repeat(Math.max(0, payloadBytes - 14)) });
const deltas = Array.from({ length: deltaCount }, (_, index) => json.slice(Math.floor((index * json.length) / deltaCount), Math.floor(((index + 1) * json.length) / deltaCount)));
const expectedFullBufferUnits = deltas.reduce((total, _delta, index) => total + deltas.slice(0, index + 1).reduce((size, part) => size + part.length, 0), 0);

function cursorBlock(): ToolCallState {
	return { type: "toolCall", id: "cursor", name: "echo", arguments: {}, [kStreamingBlockIndex]: 0, [kStreamingPartialJson]: "", [kStreamingJsonAccumulator]: new StreamingJsonAccumulator<ToolCall["arguments"]>(), [kStreamingBlockKind]: "mcp", [kStreamingEnvelopeId]: "cursor" };
}
function runBefore(): number {
	const started = performance.now();
	let raw = "";
	for (const delta of deltas) { raw += delta; parseStreamingJson(raw); }
	return performance.now() - started;
}
function runAfter(): { elapsedMs: number; rawLength: number } {
	const started = performance.now();
	const cases = [
		["Anthropic", { type: "toolCall", id: "a", name: "echo", arguments: {}, partialJson: "", argumentParser: new StreamingJsonAccumulator<ToolCall["arguments"]>() }, appendAnthropicToolCallArguments],
		["Bedrock", { type: "toolCall", id: "b", name: "echo", arguments: {}, partialJson: "", argumentParser: new StreamingJsonAccumulator<ToolCall["arguments"]>() }, appendBedrockToolCallArguments],
		["Cursor", cursorBlock(), appendCursorToolCallArguments],
	] as const;
	let rawLength = 0;
	for (const [, block, append] of cases) { for (const delta of deltas) append(block as never, delta); rawLength = block.partialJson?.length ?? block[kStreamingPartialJson]?.length ?? 0; }
	return { elapsedMs: performance.now() - started, rawLength };
}
const beforeMs = runBefore();
const after = runAfter();
console.log(JSON.stringify({ label: "parse-cost microbenchmark (not end-to-end API latency)", payloadBytes: json.length, deltaCount, providers: ["Anthropic", "Bedrock", "Cursor"], before: { elapsedMs: Number(beforeMs.toFixed(3)), fullBufferParseUnits: expectedFullBufferUnits }, after: { elapsedMs: Number(after.elapsedMs.toFixed(3)), incrementalParseUnits: json.length * 3, rawLength: after.rawLength }, speedup: Number((beforeMs / after.elapsedMs).toFixed(2)), parseVolumeReduction: Number((expectedFullBufferUnits / (json.length * 3)).toFixed(2)) }, null, 2));
