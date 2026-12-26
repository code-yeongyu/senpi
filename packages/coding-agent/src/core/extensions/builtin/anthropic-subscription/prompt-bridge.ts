import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { replayHistoryImages } from "./cold-seed-images.ts";
import { appendSdkContentBlocks, neutralizeToolResultText } from "./content-blocks.ts";
import { splitNewTurn } from "./new-turn.ts";
import type { PromptCacheTtl } from "./prompt-cache-ttl.ts";
import type { ContentBlockParam, SDKUserMessage } from "./sdk-boundary.ts";
import { mapPiToolNameToSdk } from "./tools.ts";

export { mapPiToolNameToSdk } from "./tools.ts";

function contentToText(
	message: AssistantMessage,
	model: Model<Api> | undefined,
	customToolNameToSdk?: ReadonlyMap<string, string>,
): string {
	const sameModel =
		model && message.provider === model.provider && message.api === model.api && message.model === model.id;
	return message.content
		.filter((block) => block.type !== "thinking" || sameModel)
		.map((block) => {
			if (block.type === "text") return block.text;
			if (block.type === "thinking") return block.thinking;
			if (block.type === "toolCall") {
				return `Historical tool call (non-executable): ${mapPiToolNameToSdk(block.name, customToolNameToSdk)} args=${JSON.stringify(block.arguments)}`;
			}
			return `[${block.type}]`;
		})
		.join("\n");
}

function appendContentBlocks(blocks: ContentBlockParam[], content: string | readonly unknown[]): boolean {
	return appendSdkContentBlocks(blocks, content);
}

/**
 * Text that closes the replayed history. Everything after it (recovered tool results, the
 * response instruction, the final user message) changes every turn, so it stays after the
 * cache breakpoint.
 */
export const CONVERSATION_HISTORY_CLOSER = "\n</conversation_history>";

/**
 * The current turn's tool images go after the history closer, past the cache breakpoint, so the history bytes stay the
 * same when the turn ends and these images are no longer sent (senpi#5275).
 */
const CURRENT_TURN_IMAGES_OPENER = "\n<current_turn_tool_images>\n";
const CURRENT_TURN_IMAGES_CLOSER = "\n</current_turn_tool_images>";

export const RESPOND_TO_USER_INSTRUCTION =
	'The above is the conversation history so far, provided as context. Respond as the assistant to the user message below only. Never emit "USER:" or "ASSISTANT:" labels or continue the transcript.';

/**
 * A replay that ends with tool results (a model switch or fallback mid-turn) has no new user message. Saying "the
 * user message below" there made the model read the last tool output, often images it generated itself, as something
 * the user had just sent (senpi#2768).
 */
export const CONTINUE_TURN_INSTRUCTION =
	'The above is the conversation history so far, provided as context. There is no new user message: the last entries are results of tool calls you made in your current turn, not anything the user sent. Continue that turn as the assistant. Never emit "USER:" or "ASSISTANT:" labels or continue the transcript.';

export type PromptBlockOptions = {
	/** Flat history bypasses the native message transform. Only replay thinking from this model. */
	model?: Model<Api>;
	/**
	 * Mark the last history text block as a prompt-cache breakpoint with this lifetime. History only grows by
	 * appending, so the next rebuilt prompt starts with the same bytes up to here and reads them from cache
	 * (senpi#2982). The lifetime must equal the one Claude Code is pinned to (see prompt-cache-ttl.ts). Only for
	 * one-shot queries: a resident session keeps this user message in its transcript, where Claude Code adds its own.
	 */
	cacheBreakpoint?: PromptCacheTtl;
};

/** Claude Code drops a breakpoint set on an image, so the last text block of the history carries it. */
function markCacheBreakpoint(blocks: ContentBlockParam[], historyStart: number, ttl: PromptCacheTtl): void {
	for (let index = blocks.length - 1; index >= historyStart; index--) {
		const block = blocks[index];
		if (block?.type !== "text") continue;
		blocks[index] = { ...block, cache_control: { type: "ephemeral", ttl } };
		return;
	}
}

/**
 * Join neighbouring text blocks from `from` on. The API finds an earlier cache entry only within 20 blocks before a
 * breakpoint, so the results of one wide tool turn may not each add blocks of their own (senpi#2988).
 */
function joinTextBlocks(blocks: ContentBlockParam[], from: number): void {
	for (let index = blocks.length - 1; index > from; index--) {
		const block = blocks[index];
		const previous = blocks[index - 1];
		if (block?.type !== "text" || previous?.type !== "text") continue;
		blocks.splice(index - 1, 2, { type: "text", text: previous.text + block.text });
	}
}

export function buildPromptBlocks(
	context: Context,
	customToolNameToSdk?: ReadonlyMap<string, string>,
	toolWatchNote?: string,
	options: PromptBlockOptions = {},
): ContentBlockParam[] {
	const blocks: ContentBlockParam[] = [];
	const pushText = (text: string): void => {
		blocks.push({ type: "text", text });
	};
	const { historyLength, newTurn } = splitNewTurn(context.messages);
	const history = context.messages.slice(0, historyLength);
	// No new user message and the history ends with tool results: a model switch or fallback inside a turn.
	const continuesTurn = newTurn.length === 0 && history.at(-1)?.role === "toolResult";

	if (history.length > 0) {
		const historyStart = blocks.length;
		pushText("<conversation_history>\n");
		let hasPreviousTurn = false;
		const pushPrefix = (label: string): void => {
			pushText(`${hasPreviousTurn ? "\n\n" : ""}${label}\n`);
			hasPreviousTurn = true;
		};

		const replayedImages = replayHistoryImages(history, (name) => mapPiToolNameToSdk(name, customToolNameToSdk), {
			inProgressTurn: continuesTurn,
		});
		let afterToolResult = false;
		for (const [index, message] of history.entries()) {
			const continuesToolResults = afterToolResult;
			afterToolResult = message.role === "toolResult";
			if (message.role === "user") {
				pushPrefix("USER:");
				if (!appendContentBlocks(blocks, replayedImages.history.get(index) ?? message.content))
					pushText("(see attached image)");
				continue;
			}
			if (message.role === "assistant") {
				const text = contentToText(message, options.model, customToolNameToSdk);
				if (text.length === 0) continue;
				pushPrefix("ASSISTANT:");
				pushText(text);
				continue;
			}
			if (message.role === "configurationUpdate" || message.role === "system") continue;
			pushPrefix(
				`TOOL RESULT (historical ${mapPiToolNameToSdk(message.toolName, customToolNameToSdk)}, id=${message.toolCallId}):`,
			);
			const toolResultStart = blocks.length;
			if (!appendContentBlocks(blocks, replayedImages.history.get(index) ?? message.content))
				pushText("(see attached image)");
			neutralizeToolResultText(blocks, toolResultStart);
			joinTextBlocks(blocks, toolResultStart - (continuesToolResults ? 2 : 1));
		}
		if (options.cacheBreakpoint !== undefined) markCacheBreakpoint(blocks, historyStart, options.cacheBreakpoint);
		pushText(CONVERSATION_HISTORY_CLOSER);
		if (replayedImages.currentTurn.length > 0) {
			pushText(CURRENT_TURN_IMAGES_OPENER);
			appendContentBlocks(blocks, replayedImages.currentTurn);
			pushText(CURRENT_TURN_IMAGES_CLOSER);
		}
	}

	if (toolWatchNote?.trim()) {
		pushText("<recovered_tool_results>\n");
		pushText(toolWatchNote.trim());
		pushText("\n</recovered_tool_results>");
	}
	// Both sentences speak of what stands above them; a first message has nothing above it.
	if (blocks.length > 0) pushText(continuesTurn ? CONTINUE_TURN_INSTRUCTION : RESPOND_TO_USER_INSTRUCTION);
	for (const message of newTurn) {
		if (!appendContentBlocks(blocks, message.content)) pushText("(see attached image)");
	}
	return blocks;
}

/**
 * A prompt that builds its blocks each time it is iterated. A failover retry hands the same prompt to a fresh query,
 * and an async generator would be exhausted by then; building late also lets the blocks follow the auth lane the
 * attempt resolved (its pinned cache lifetime).
 */
export function buildDeferredPromptStream(build: () => ContentBlockParam[]): AsyncIterable<SDKUserMessage> {
	return { [Symbol.asyncIterator]: () => buildPromptStream(build())[Symbol.asyncIterator]() };
}

export function buildPromptStream(promptBlocks: ContentBlockParam[]): AsyncIterable<SDKUserMessage> {
	return (async function* () {
		yield {
			type: "user",
			message: { role: "user", content: promptBlocks } as SDKUserMessage["message"],
			parent_tool_use_id: null,
			session_id: "prompt",
		};
	})();
}
