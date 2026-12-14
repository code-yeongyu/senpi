import { expect, it } from "vitest";
import { toAnthropicMessageParams } from "../src/api/anthropic-messages.ts";
import { convertMessages } from "../src/api/google-shared.ts";
import { convertResponsesMessages } from "../src/api/openai-responses-shared.ts";
import type { Message, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { claudeModel } from "./tool-call-middleware/capture-terminal-fixtures.ts";
import { createAssistantMessage } from "./tool-call-middleware/invoke-recovery-stream-fixtures.ts";

const google: Model<"google-generative-ai"> = {
	...claudeModel,
	provider: "google",
	api: "google-generative-ai",
	id: "gemini-4-neon",
};
const leak = '[Tool Call: read (id: toolu_old)]\nArguments: {"path":"old.txt"}';
const call = { type: "toolCall" as const, name: "read", id: "toolu_live", arguments: { path: "live.txt" } };
const result: Message = {
	role: "toolResult",
	toolName: call.name,
	toolCallId: call.id,
	content: [{ type: "text", text: "file data" }],
	isError: false,
	timestamp: 1,
};
const leaked = createAssistantMessage([{ type: "text", text: "Checking.\n" + leak }]);
const user: Message = { role: "user", content: "Continue", timestamp: 0 };

it.each(["```", "~~~"])("preserves a %s example but neutralizes a subsequent saved action", (fence) => {
	const example = fence + "text\n" + leak + "\n" + fence;
	const saved = createAssistantMessage([{ type: "text", text: example + "\n" + leak }]);
	const wire = convertMessages(google, normalizeContext({ messages: [user, saved] }));
	const text = wire[1]?.parts?.[0]?.text;
	expect(text?.slice(0, example.length)).toBe(example);
	expect(text?.slice(example.length)).not.toContain("[Tool Call:");
});

// #8669: an old text-only stop is not a native invocation and must never acquire a result.
it("keeps foreign unsigned steps paired without teaching an action or inventing execution", () => {
	const messages = [user, createAssistantMessage([call], "toolUse"), result, leaked, user];
	const wire = convertMessages(google, normalizeContext({ messages }));
	expect(wire[1]?.parts?.[0]?.text).toContain("toolu_live");
	expect(wire[2]?.parts?.[0]?.text).toContain("file data");
	expect(wire.flatMap((turn) => turn.parts ?? []).every((p) => !p.functionCall && !p.functionResponse)).toBe(true);
	expect(JSON.stringify(wire)).not.toContain("[Tool Call:");
	expect(JSON.stringify(wire)).toContain("Checking.");
	expect(leaked.content).toEqual([{ type: "text", text: "Checking.\n" + leak }]);
});

it("keeps signed calls native at home and replays the same pair on both foreign protocols", () => {
	const signed = {
		...createAssistantMessage([{ ...call, thoughtSignature: "c2ln" }], "toolUse"),
		model: google.id,
		api: google.api,
		provider: google.provider,
	};
	const messages = [user, signed, result, { ...leaked, provider: google.provider, api: google.api, model: google.id }];
	const context = normalizeContext({ messages });
	const home = convertMessages(google, context);
	expect(home[1]?.parts?.[0]).toMatchObject({ functionCall: { id: call.id }, thoughtSignature: "c2ln" });
	expect(home[2]?.parts?.[0]?.functionResponse?.id).toBe(call.id);
	const anthropic = toAnthropicMessageParams(messages, claudeModel).messages;
	expect(anthropic[1]?.content).toMatchObject([{ type: "tool_use", id: call.id, input: call.arguments }]);
	expect(anthropic[2]?.content).toMatchObject([{ type: "tool_result", tool_use_id: call.id }]);
	const responses = convertResponsesMessages(
		{ ...google, provider: "openai", api: "openai-responses", compat: undefined },
		context,
		new Set(),
	);
	expect(responses[1]).toMatchObject({ type: "function_call", call_id: call.id });
	expect(responses[2]).toMatchObject({ type: "function_call_output", call_id: call.id });
	for (const wire of [home, anthropic, responses]) expect(JSON.stringify(wire)).not.toContain("[Tool Call:");
});
