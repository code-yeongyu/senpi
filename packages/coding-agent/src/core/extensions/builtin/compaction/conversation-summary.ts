import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	contentText,
	type Message,
	repairOrphanedToolResults,
} from "@earendil-works/pi-ai";
import {
	consumeStreamWithIdleTimeout,
	DEFAULT_SUMMARIZATION_IDLE_TIMEOUT_MS,
} from "../../../compaction/stream-watchdog.ts";
import { beginDeliveryOperation } from "../../../delivery-timing.ts";
import { convertToLlm, IMAGE_ELISION_PLACEHOLDER } from "../../../messages.ts";
import { buildSessionProjection, type SessionEntry } from "../../../session-manager.ts";
import { CLAUDE_SDK_OAUTH_API_ID } from "../anthropic-subscription/api-id.ts";
import { IDLE_SUMMARY_MAX_TOKENS } from "../cache-keepalive/policy.ts";
import { admitContextToolResults } from "./orchestration.ts";
import type { SpeculativeCompactionContext, SpeculativeCompactionSnapshot } from "./speculative.ts";
import { getSummaryText, SUMMARY_TOKEN_HEADROOM } from "./speculative-summary.ts";
import { recordSummaryUsage } from "./summary-usage.ts";

const OPENING_CHARACTERS = 200;

const MAX_WASTED_ATTEMPTS = 2;

/** What a session remembers and reports about its summaries asked on top of the conversation. */
export interface ConversationSummaryState {
	/** Per model, how many paid attempts in a row gave no summary. Each of them made its compaction pay for two requests. */
	readonly wastedAttempts: Map<string, number>;
	/** Told why the attempt gave no summary. Whatever it reported as progress is void. */
	onUnused?(reason: string): void;
}

/** APIs that bill a request's repeated prefix at the cache-read price only when tools, effort and messages all match. */
function billsRepeatedPrefixAsRead(api: Api): boolean {
	return api === CLAUDE_SDK_OAUTH_API_ID || api === "anthropic-messages" || api === "openai-completions";
}

function openingText(message: AgentMessage): string | undefined {
	if (message.role === "user" || message.role === "custom") return contentText(message.content).trim() || undefined;
	if (message.role !== "assistant") return undefined;
	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text.trim()] : []))
		.find((text) => text !== "");
}

/** Values only: the Claude subscription lane's transcript holds the same call under other argument names. */
function calledWith(message: AgentMessage): string[] {
	if (message.role !== "assistant") return [];
	return message.content.flatMap((block) =>
		block.type === "toolCall" ? Object.values(block.arguments).filter((value) => typeof value === "string") : [],
	);
}

/** Words that describe one message and no other, and that message's place in the request. */
interface KeptMark {
	readonly words: string;
	readonly position: number;
}

/** The words have to fit exactly one message of the conversation and one of the request that carries it. */
function markOf(
	message: AgentMessage,
	conversation: readonly AgentMessage[],
	sent: readonly Message[],
): KeptMark | undefined {
	const unique = (words: string, matches: (other: AgentMessage) => boolean): KeptMark | undefined =>
		conversation.filter(matches).length === 1 && sent.filter(matches).length === 1
			? { words, position: sent.findIndex(matches) }
			: undefined;
	// One line: a provider lane may shorten a repeated output below its heading after this text is written.
	const text = openingText(message)?.split("\n", 1)[0]?.slice(0, OPENING_CHARACTERS);
	if (text !== undefined)
		return unique(`begins with ${JSON.stringify(text)}`, (other) => openingText(other)?.startsWith(text) === true);
	const value = calledWith(message)
		.reduce((longest, other) => (other.length > longest.length ? other : longest), "")
		.slice(0, OPENING_CHARACTERS);
	if (value.trim() === "") return undefined;
	return unique(`calls a tool with ${JSON.stringify(value)} in its arguments`, (other) =>
		calledWith(other).some((argument) => argument.includes(value)),
	);
}

/**
 * Describes the first kept message that can be told apart. The request may lack or shorten a message the conversation
 * holds, so a mark has to be found in both. Moving on to a later message only summarizes a kept one twice.
 */
function keptRangeMark(
	kept: readonly AgentMessage[],
	conversation: readonly AgentMessage[],
	sent: readonly Message[],
): KeptMark {
	for (const message of kept) {
		const mark = markOf(message, conversation, sent);
		if (mark !== undefined) return mark;
	}
	throw new Error("no kept message can mark the range");
}

function textOf({ content }: Message): string {
	return typeof content === "string" ? content : contentText(content.filter((block) => block.type === "text"));
}

function hasBlock({ content }: Message, matches: (block: { type: string; text?: string }) => boolean): boolean {
	return typeof content !== "string" && content.some(matches);
}

const picturesOf = ({ content }: Message): string[] =>
	typeof content === "string" ? [] : content.flatMap((block) => (block.type === "image" ? [block.data] : []));

const lostImage = (message: Message) =>
	hasBlock(message, (block) => block.text?.startsWith(IMAGE_ELISION_PLACEHOLDER) === true);

/**
 * Whether the request still holds every message of `range` as a turn first carried it. Past half of the window the turn's
 * own requests lose old tool output, and near its end old messages; a summary of what is left would lose them for good.
 */
function holdsWhole(
	range: readonly AgentMessage[],
	sent: readonly Message[],
	{ contextWindow, preparation }: SpeculativeCompactionSnapshot,
): boolean {
	const keyOf = (message: Message) =>
		`${message.role} ${message.role === "toolResult" ? message.toolCallId : message.timestamp}`;
	const held = Map.groupBy(sent, keyOf);
	// What the conversion adds itself, such as a reply-language note after the last tool result, is no message of the range.
	const fromUser = new Set(
		range.flatMap((message) =>
			message.role === "toolResult" || message.role === "assistant" ? [] : [message.timestamp],
		),
	);
	const userTexts = sent.flatMap((message) => (message.role === "user" ? [textOf(message)] : []));
	const userPictures = new Set(sent.flatMap((message) => (message.role === "user" ? picturesOf(message) : [])));
	const carried = convertToLlm(
		admitContextToolResults(range.slice(), contextWindow, preparation.settings.toolAdmissionEnabled !== false),
	);
	return repairOrphanedToolResults(carried).every((message) => {
		if (message.role === "system" || (message.role === "user" && !fromUser.has(message.timestamp))) return true;
		const text = textOf(message);
		const same = held.get(keyOf(message));
		if (hasBlock(message, (block) => block.type === "image") && same?.some(lostImage)) return false;
		// By content: a live custom message and its session entry differ by a few milliseconds, and others share one.
		if (message.role === "user")
			return text !== ""
				? userTexts.some((other) => other.includes(text))
				: picturesOf(message).every((picture) => userPictures.has(picture));
		return same?.some((other) => textOf(other).includes(text)) === true;
	});
}

/** Whether an answer was edited or left out since the last compaction, after which the provider session starts anew. */
function editsAnswer(branch: readonly SessionEntry[]): boolean {
	const answers = new Set(
		branch.flatMap((entry) => (entry.type === "message" && entry.message.role === "assistant" ? [entry.id] : [])),
	);
	return branch
		.slice(branch.findLastIndex((entry) => entry.type === "compaction") + 1)
		.some((entry) => entry.type === "context_edit" && answers.has(entry.targetId));
}

/** The instruction for the request that carries `sent`. Throws when that request cannot give the whole summary. */
function questionFor(snapshot: SpeculativeCompactionSnapshot, instruction: string, sent: readonly Message[]): string {
	// Claude Code answers from its own transcript, which holds an edited answer in its first wording.
	if (snapshot.model.api === CLAUDE_SDK_OAUTH_API_ID && editsAnswer(snapshot.branchEntries ?? []))
		throw new Error("an answer was edited");
	const { entries, messages } = buildSessionProjection(snapshot.branchEntries ?? []);
	const firstKept = entries.findIndex(({ sourceEntry }) => sourceEntry.id === snapshot.preparation.firstKeptEntryId);
	if (firstKept < 0) throw new Error("the first kept entry is not in the conversation");
	const range = entries.slice(0, firstKept).flatMap((entry) => entry.messages);
	const kept = entries.slice(firstKept).flatMap((entry) => entry.messages);
	const mark = keptRangeMark(kept, messages, sent);
	if (!holdsWhole(range, sent.slice(0, mark.position), snapshot))
		throw new Error("the turn's request no longer holds the whole range before the mark");
	return instruction + rangeNote(mark.words);
}

/** Adapted from the extension @vibewriter-hand shared in senpi#9600. */
function rangeNote(keptMark: string): string {
	return `

[RANGE OF THIS SUMMARY]
Summarize only the part of the conversation that comes before the message that ${keptMark}. That message and everything after it stay in the conversation word for word, after your summary.
- Write the summary as of the moment before that message. Work that was open there is open.
- Keep every exact value, path, command, result and finding from before that message, even where a later message repeats, settles or replaces it.
- Add nothing that only the later messages say.
Do not call any tool. Answer with text only.`;
}

/**
 * First attempt at a summary: the turn's own request with the instruction after it, so the whole conversation is read
 * from the prompt cache instead of written again (senpi#9600). Resolves `undefined` when that request does not apply or
 * gives no usable summary; the caller then sends the separate summary request. Nothing the answer calls is run.
 */
export async function summarizeOnConversation(options: {
	context: SpeculativeCompactionContext;
	snapshot: SpeculativeCompactionSnapshot;
	instruction: string;
	maxDurationMs: number;
	onProgress?: (delta: string) => void;
	state: ConversationSummaryState;
	signal?: AbortSignal;
}): Promise<string | undefined> {
	const { context, snapshot, signal } = options;
	const { model, promptVariant } = snapshot;
	if (!context.streamConversationFork || !billsRepeatedPrefixAsRead(model.api) || snapshot.withoutImages)
		return undefined;
	if (promptVariant === "append-only" || promptVariant === "branch") return undefined;
	const modelKey = `${model.provider}/${model.id}`;
	const wasted = options.state.wastedAttempts.get(modelKey) ?? 0;
	if (wasted >= MAX_WASTED_ATTEMPTS) return undefined;
	const conversationTokens = context.getContextUsage()?.tokens;
	if (
		typeof conversationTokens !== "number" ||
		conversationTokens + Math.ceil(options.instruction.length / 4) + SUMMARY_TOKEN_HEADROOM > snapshot.contextWindow
	)
		return undefined;

	const unused = (reason: string): undefined => {
		if (!signal?.aborted) options.state.onUnused?.(reason);
		return undefined;
	};
	const controller = new AbortController();
	const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
	let stream: AssistantMessageEventStream | undefined;
	// A refusal costs nothing: its stream holds an error and nothing before it.
	let answering = false;
	const failed = (reason: string, paid: boolean): undefined => {
		if (paid && !signal?.aborted) options.state.wastedAttempts.set(modelKey, wasted + 1);
		return unused(reason);
	};
	const question = (sent: readonly Message[]) => {
		if (context.model?.provider !== model.provider || context.model.id !== model.id)
			throw new Error("the model changed");
		return questionFor(snapshot, options.instruction, sent);
	};
	const opened = context
		.streamConversationFork(question, {
			signal: requestSignal,
			...(snapshot.cacheIdle
				? {
						maxTokens: IDLE_SUMMARY_MAX_TOKENS,
						requireAnthropicPromptCache: snapshot.cacheIdle.prefix,
					}
				: {}),
		})
		.then((started) => {
			stream = started;
			void started.result().then(
				(message) => {
					recordSummaryUsage(context, model, message.usage);
					if (message.stopReason !== "aborted" && message.stopReason !== "error") {
						snapshot.cacheIdle?.onUsage(message.usage);
					}
				},
				() => {},
			);
			return started;
		});
	const finishTiming = beginDeliveryOperation("summary_extension");
	let answer: AssistantMessage | undefined;
	try {
		answer = await consumeStreamWithIdleTimeout(opened, {
			idleTimeoutMs: DEFAULT_SUMMARIZATION_IDLE_TIMEOUT_MS,
			maxDurationMs: options.maxDurationMs,
			abort: () => controller.abort(),
			signal,
			onEvent: (event) => {
				if (event.type !== "error") answering = true;
				if (event.type === "text_delta" && event.delta) options.onProgress?.(event.delta);
			},
			settle: async () => await stream?.result(),
		});
	} catch (error) {
		return failed(error instanceof Error ? error.message : String(error), stream !== undefined);
	} finally {
		finishTiming?.();
	}
	if (!answer) return undefined;
	// Some servers end an answer that calls a tool with "stop", and so does a search the provider runs itself.
	const callsTool = answer.content.some(
		(block) => block.type === "toolCall" || (block.type === "providerNative" && block.subtype.endsWith("tool_use")),
	);
	if (callsTool) {
		options.state.wastedAttempts.set(modelKey, MAX_WASTED_ATTEMPTS);
		return unused("the answer called a tool");
	}
	if (answer.stopReason !== "stop")
		return failed(answer.errorMessage ?? `the answer ended with ${answer.stopReason}`, answering);
	const summary = getSummaryText(answer);
	if (summary) {
		options.state.wastedAttempts.delete(modelKey);
		return summary;
	}
	options.state.wastedAttempts.set(modelKey, MAX_WASTED_ATTEMPTS);
	return unused("the answer was empty");
}
