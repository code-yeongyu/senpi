import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	EMPTY_THINKING_RUN_ERROR,
	isRetryableAssistantError,
	MAX_EMPTY_THINKING_BLOCKS,
	type Model,
} from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { agentLoop } from "../src/index.ts";
import type { AgentMessage } from "../src/types.ts";

const MODEL: Model<"openai-responses"> = {
	id: "test-model",
	name: "Test Model",
	api: "openai-responses",
	provider: "test",
	baseUrl: "https://example.invalid",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};
type Block = AssistantMessage["content"][number];
const empty = (count: number): Block[] =>
	Array.from({ length: count }, (_, index) => ({ type: "thinking", thinking: "", thinkingSignature: `s${index}` }));
const thought: Block = { type: "thinking", thinking: "a real thought" };
const text: Block = { type: "text", text: "the answer" };
const call: Block = { type: "toolCall", id: "c1", name: "missing", arguments: {} };

/** Streams `blocks` and then ends the reply; answers what the loop made of it and how many blocks it was sent. */
async function reply(blocks: Block[], model: Model<"openai-responses"> | Model<"openai-completions"> = MODEL) {
	let sent = 0;
	let stoppedEarly = false;
	let requests = 0;
	const stream = agentLoop(
		[{ role: "user", content: "go", timestamp: 0 }],
		{ systemPrompt: "", messages: [], tools: [] },
		{ model, convertToLlm: (messages: AgentMessage[]) => messages as never },
		undefined,
		(_model, _context, options) => {
			const out = createAssistantMessageEventStream();
			requests += 1;
			let finished = false;
			// The loop also aborts a request that is through, so only an abort before the end counts.
			options?.signal?.addEventListener("abort", () => {
				if (!finished) stoppedEarly = true;
			});
			const content: Block[] = [];
			const message: AssistantMessage = {
				role: "assistant",
				api: MODEL.api,
				provider: MODEL.provider,
				model: MODEL.id,
				content,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1,
			};
			void (async () => {
				out.push({ type: "start", partial: message });
				for (const [contentIndex, block] of (requests === 1 ? blocks : [text]).entries()) {
					if (options?.signal?.aborted) return;
					if (requests === 1) sent += 1;
					content.push(block);
					if (block.type === "thinking") {
						out.push({ type: "thinking_start", contentIndex, partial: message });
						out.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: message });
					} else if (block.type === "text") {
						out.push({ type: "text_start", contentIndex, partial: message });
						out.push({ type: "text_delta", contentIndex, delta: block.text, partial: message });
						out.push({ type: "text_end", contentIndex, content: block.text, partial: message });
					} else if (block.type === "toolCall") {
						message.stopReason = "toolUse";
						out.push({ type: "toolcall_start", contentIndex, partial: message });
						out.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: message });
					}
					await new Promise((resolve) => setImmediate(resolve));
				}
				finished = true;
				out.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
			})();
			return out;
		},
	);
	for await (const _event of stream);
	const first = (await stream.result()).find((message) => message.role === "assistant");
	if (first?.role !== "assistant") throw new Error("no reply");
	return { first, sent, stoppedEarly };
}

// oh-my-openagent#18035: a model produced more than 1,300 empty thinking blocks, and nothing ended the reply.
it("ends a reply at the limit of empty thinking blocks in a row, as an error that is retried", async () => {
	const { first, sent, stoppedEarly } = await reply([...empty(1_300), text]);

	expect(first).toMatchObject({ stopReason: "error", errorMessage: EMPTY_THINKING_RUN_ERROR });
	expect(isRetryableAssistantError(first)).toBe(true);
	expect(stoppedEarly).toBe(true);
	expect(sent).toBeLessThan(MAX_EMPTY_THINKING_BLOCKS + 10);
});

// These replies are held back until they say something, so the loop would see the blocks only at the end.
it("ends such a reply of a model whose empty replies are recovered", async () => {
	const kimi: Model<"openai-completions"> = { ...MODEL, id: "kimi-test", api: "openai-completions" };
	const { first, sent, stoppedEarly } = await reply([...empty(1_300), text], kimi);

	expect(first).toMatchObject({ stopReason: "error", errorMessage: EMPTY_THINKING_RUN_ERROR });
	expect(stoppedEarly).toBe(true);
	expect(sent).toBeLessThan(MAX_EMPTY_THINKING_BLOCKS + 10);
});

it("leaves a reply alone that says something before the limit", async () => {
	const { first } = await reply([...empty(MAX_EMPTY_THINKING_BLOCKS - 1), text]);

	expect(first.stopReason).toBe("stop");
	expect(first.content.at(-1)).toEqual(text);
});

it.each([
	["text", text],
	["a tool call", call],
	["thinking with content", thought],
])("counts from the start again after %s", async (_name, block) => {
	const most = empty(MAX_EMPTY_THINKING_BLOCKS - 1);
	const { first } = await reply([...most, block, ...most, text]);

	expect(first.errorMessage).toBeUndefined();
	expect(first.content).toHaveLength(2 * most.length + 2);
});
