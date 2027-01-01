import { describe, expect, it } from "vitest";
import {
	type CapturedToolCall,
	createToolCallMetric,
	recordToolCall,
	toolCallResultDetails,
} from "../src/tool/call-capture.ts";

// A nested call's details ride on its summary (persisted with the eval result) only so the tool's own renderResult can
// draw the row (oh-my-openagent#12994); the copy is plain JSON and bounded, never the live object.
describe("nested call details", () => {
	it("keeps a JSON copy of a tool result's details on the enriched summary", () => {
		const toolCalls: CapturedToolCall[] = [];
		const details = toolCallResultDetails({ content: [], details: { result: { kind: "ok", threads: [] } } });
		recordToolCall(
			toolCalls,
			true,
			{
				metric: createToolCallMetric("thread_list", 0),
				startedAt: 0,
				includeDetails: true,
				callId: "c-1",
				args: { args: {}, truncated: false },
				storedArgs: { args: {}, truncated: false },
			},
			undefined,
			undefined,
			details,
		);

		expect(toolCalls[0]?.stored.details).toEqual({ result: { kind: "ok", threads: [] } });
	});

	it("drops details that are too large or not JSON", () => {
		expect(toolCallResultDetails({ content: [], details: { blob: "x".repeat(20_000) } })).toBeUndefined();
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(toolCallResultDetails({ content: [], details: cyclic })).toBeUndefined();
		expect(toolCallResultDetails({ content: [], details: undefined })).toBeUndefined();
	});

	it("keeps a stored preview of a very large result short and redacted", () => {
		const toolCalls: CapturedToolCall[] = [];
		const args = { args: {}, truncated: false };
		const metric = createToolCallMetric("read", 0);
		const sample = `ghp_${"q".repeat(36)}`;
		recordToolCall(
			toolCalls,
			true,
			{ metric, startedAt: 0, includeDetails: true, callId: "c-1", args, storedArgs: args },
			`first ${sample} ${"line ".repeat(1_000_000)}`,
			undefined,
		);

		expect(toolCalls[0]?.stored.resultPreview).toMatch(/^first \[REDACTED\] line .*…$/u);
		expect(toolCalls[0]?.live.resultPreview).toContain(sample);
	});
});
