import type { AgentMessage, StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { isContextOverflow, type RetryCallbacks, type RetryPolicy } from "@earendil-works/pi-ai";
import type { AssistantMessage, Model, Usage } from "@earendil-works/pi-ai/compat";
import {
	allowOverflowRetry,
	boundSummarizationInput,
	estimateSerializedTokens,
	SummarizationOverflowExhaustedError,
	shrinkSummarizationInputForOverflowRetry,
} from "./overflow-retry.ts";
import { serializeSummarizationInput } from "./summarization-input-text.ts";
import { convertToLlm } from "../messages.ts";
import { combineUsage } from "../usage-totals.ts";
import {
	buildSummarizationContext,
	type CacheFriendlySummaryOptions,
	type CompactionDetails,
	type CompactionPreparation,
	type CompactionResult,
	cacheFriendlyContextFits,
	completeSummarization,
	createSummarizationOptions,
	generateSummaryWithUsage,
	getSummarizationFailure,
	type SummarizationStreamFn,
} from "./compaction.ts";
import { appendChunkLog, renderLog } from "./chunks/chunk-log.ts";
import { parseChunkAnswer } from "./chunks/chunk-schema.ts";
import type { BudgetConfig, Chunk, Slots } from "./chunks/chunk-core.ts";
import {
	computeFileLists,
	contentTextForSummary,
	formatFileOperations,
	SUMMARIZATION_SYSTEM_PROMPT,
	serializeConversation,
} from "./utils.ts";

const renderChunkForCost = (chunk: Chunk): string => JSON.stringify(chunk);

const TURN_PREFIX_SUMMARIZATION_PROMPT = `The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.

Create a concise checkpoint of the user's request and the progress shown above. This checkpoint will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.`;

const SOURCE_CONTEXT_TURN_PREFIX_SUMMARIZATION_PROMPT = `The messages above are context from an ongoing conversation whose final turn is still in progress. Later messages of that turn are stored separately and do not need to be reconstructed.

The conversation may also contain complete earlier turns for background. Summarize only the final, incomplete turn. It begins with the last user-role request before this instruction. Do not summarize earlier turns except for details needed to understand the final turn.

Create a concise checkpoint of that request and the progress shown so far. This checkpoint will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.`;

/**
 * Generate summaries for compaction using prepared data.
 * Returns CompactionResult - SessionManager adds uuid/parentUuid when saving.
 *
 * @param preparation - Pre-calculated preparation from prepareCompaction()
 * @param customInstructions - Optional custom focus for the summary
 * @param cacheFriendly - Active provider contexts and request settings for cache-friendly summarization
 */
export async function compact(
	preparation: CompactionPreparation,
	model: Model<any>,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	customInstructions?: string,
	signal?: AbortSignal,
	extraBody?: Record<string, unknown>,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	cacheFriendly?: CacheFriendlySummaryOptions,
): Promise<CompactionResult> {
	const {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
		settings,
		previousChunkLog: initialChunkLog,
		anchor,
	} = preparation;

	// Generate summaries and merge into one
	let summary: string;
	let summaryUsage: Usage;
	let chunkLog: import("./chunks/chunk-log.ts").ChunkLog | undefined;
	let previousChunkLog = initialChunkLog;

	if (settings.strategy === "append-only") {
		const budget: BudgetConfig = {
			maxLive: 8,
			batch: 5,
			cap: Math.max(1, Math.floor((settings.summaryCapRatio ?? 0.6) * Math.max(1, model.contextWindow))),
			lowWater: Math.max(1, Math.floor((settings.summaryCapRatio ?? 0.6) * 0.75 * Math.max(1, model.contextWindow))),
		};
		const append = async (messages: AgentMessage[], instruction: string): Promise<Usage | undefined> => {
			if (messages.length === 0) return undefined;
			const sourceText = serializeConversation(convertToLlm(messages));
			const first = await generateSummaryWithUsage(
				messages,
				model,
				settings.reserveTokens,
				apiKey,
				headers,
				signal,
				`${instruction}${customInstructions ? `\n${customInstructions}` : ""}`,
				undefined,
				extraBody,
				thinkingLevel,
				streamFn,
				env,
				transformContext,
				retry,
				callbacks,
				sessionId,
				{ sourceContext: cacheFriendly?.sourceContext, requestOptions: cacheFriendly?.requestOptions },
				settings.summarizationMaxDurationMs,
			);
			let answer = first.text;
			const knownTodoIds = previousChunkLog?.chunks.flatMap((chunk) => chunk.todo.map((item) => item.id)) ?? [];
			let parsed = parseChunkAnswer(answer, sourceText, previousChunkLog?.nextSeq ?? 1, knownTodoIds);
			let usage = first.usage;
			if (!parsed.slots) {
				const second = await generateSummaryWithUsage(
					messages,
					model,
					settings.reserveTokens,
					apiKey,
					headers,
					signal,
					`${instruction}\nValidation errors: ${parsed.errors.join("; ")}`,
					undefined,
					extraBody,
					thinkingLevel,
					streamFn,
					env,
					transformContext,
					retry,
					callbacks,
					sessionId,
					{ sourceContext: cacheFriendly?.sourceContext, requestOptions: cacheFriendly?.requestOptions },
					settings.summarizationMaxDurationMs,
				);
				answer = second.text;
				parsed = parseChunkAnswer(answer, sourceText, previousChunkLog?.nextSeq ?? 1, knownTodoIds);
				usage = combineUsage(first.usage, second.usage);
			}
			const slots: Slots = parsed.slots ?? {
				goal: [],
				decisions: [],
				facts: [],
				done: [],
				todo: [],
				forbidden: [],
				opaque: [answer],
			};
			const next = appendChunkLog(
				previousChunkLog,
				slots,
				anchor ?? "",
				budget,
				(chunk: Chunk) => Math.ceil(Buffer.byteLength(renderChunkForCost(chunk)) / 4),
				{ readFiles: [...fileOps.read], modifiedFiles: [...fileOps.edited] },
			);
			previousChunkLog = next;
			chunkLog = next;
			return usage;
		};
		const structuredPrompt =
			"Return exactly one JSON object with keys goal, decisions, facts, done, todo, forbidden. Summarize only the messages above; do not include markdown.";
		const historyUsage = await append(messagesToSummarize, structuredPrompt);
		const prefixUsage = isSplitTurn ? await append(turnPrefixMessages, structuredPrompt) : undefined;
		const combinedUsage =
			historyUsage && prefixUsage ? combineUsage(historyUsage, prefixUsage) : (historyUsage ?? prefixUsage);
		if (!combinedUsage) throw new Error("Append-only compaction had no provider usage");
		summaryUsage = combinedUsage;
		if (!chunkLog) throw new Error("Append-only compaction had no summarizable messages");
		summary = renderLog(chunkLog);
	} else if (isSplitTurn && turnPrefixMessages.length > 0) {
		let historyText = previousSummary ?? "No prior history.";
		let historyUsage: Usage | undefined;
		if (messagesToSummarize.length > 0) {
			const historyResult = await generateSummaryWithUsage(
				messagesToSummarize,
				model,
				settings.reserveTokens,
				apiKey,
				headers,
				signal,
				customInstructions,
				previousSummary,
				extraBody,
				thinkingLevel,
				streamFn,
				env,
				transformContext,
				retry,
				callbacks,
				sessionId,
				{
					sourceContext: cacheFriendly?.sourceContext,
					requestOptions: cacheFriendly?.requestOptions,
				},
				settings.summarizationMaxDurationMs,
			);
			historyText = historyResult.text;
			historyUsage = historyResult.usage;
		}
		const turnPrefixResult = await generateTurnPrefixSummary(
			turnPrefixMessages,
			model,
			settings.reserveTokens,
			apiKey,
			headers,
			env,
			signal,
			extraBody,
			thinkingLevel,
			streamFn,
			transformContext,
			retry,
			callbacks,
			sessionId,
			{
				sourceContext: cacheFriendly?.turnPrefixSourceContext,
				requestOptions: cacheFriendly?.requestOptions,
			},
			settings.summarizationMaxDurationMs,
		);
		// Merge into single summary
		summary = `${historyText}\n\n---\n\n**Turn Context (split turn):**\n\n${turnPrefixResult.text}`;
		summaryUsage = historyUsage ? combineUsage(historyUsage, turnPrefixResult.usage) : turnPrefixResult.usage;
	} else {
		// Just generate history summary
		const result = await generateSummaryWithUsage(
			messagesToSummarize,
			model,
			settings.reserveTokens,
			apiKey,
			headers,
			signal,
			customInstructions,
			previousSummary,
			extraBody,
			thinkingLevel,
			streamFn,
			env,
			transformContext,
			retry,
			callbacks,
			sessionId,
			{
				sourceContext: cacheFriendly?.sourceContext,
				requestOptions: cacheFriendly?.requestOptions,
			},
			settings.summarizationMaxDurationMs,
		);
		summary = result.text;
		summaryUsage = result.usage;
	}

	// Compute file lists; append-only summaries keep chunk text byte-stable.
	const { readFiles, modifiedFiles } = computeFileLists(fileOps);
	if (!chunkLog) summary += formatFileOperations(readFiles, modifiedFiles);

	if (!firstKeptEntryId) {
		throw new Error("First kept entry has no UUID - session may need migration");
	}

	return {
		summary,
		firstKeptEntryId,
		tokensBefore,
		usage: summaryUsage,
		details: { readFiles, modifiedFiles, ...(chunkLog ? { chunkLog } : {}) } satisfies CompactionDetails,
	};
}

/**
 * Generate a summary for a turn prefix (when splitting a turn).
 */
async function generateTurnPrefixSummary(
	messages: AgentMessage[],
	model: Model<any>,
	reserveTokens: number,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	env?: Record<string, string>,
	signal?: AbortSignal,
	extraBody?: Record<string, unknown>,
	thinkingLevel?: ThinkingLevel,
	streamFn?: SummarizationStreamFn,
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	cacheFriendly?: Pick<CacheFriendlySummaryOptions, "sourceContext" | "requestOptions">,
	summarizationMaxDurationMs?: number,
): Promise<{ text: string; usage: Usage }> {
	const maxTokens = Math.min(
		Math.floor(0.5 * reserveTokens),
		model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
	);
	let sourceContext = cacheFriendly?.sourceContext;
	if (
		sourceContext &&
		!cacheFriendlyContextFits(
			model,
			buildSummarizationContext(SOURCE_CONTEXT_TURN_PREFIX_SUMMARIZATION_PROMPT, sourceContext),
			maxTokens,
		)
	) {
		sourceContext = undefined;
	}
	// The standalone request is bounded to the window with the same rule as the history summary (senpi#4079): a
	// turn close to the window by itself must not make its prefix summary overflow it, or the compaction never
	// succeeds. Inside the turn the request is kept and its oldest tool steps go first.
	const promptTokens = Math.ceil(
		`${SUMMARIZATION_SYSTEM_PROMPT}# Conversation\n\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}`.length /
			4,
	);
	const prepareTextSource = async () => {
		const source = transformContext ? await transformContext(messages, signal) : messages;
		const fits =
			estimateSerializedTokens(serializeConversation(convertToLlm(source))) + promptTokens + maxTokens <=
			model.contextWindow;
		return {
			source,
			messages:
				model.contextWindow > 0 && !fits
					? boundSummarizationInput(source, model.contextWindow, promptTokens)
					: source,
		};
	};
	let textSource = sourceContext ? undefined : await prepareTextSource();
	const overflowStartedAt = Date.now();
	let overflowAttempts = 0;
	let response: AssistantMessage;
	while (true) {
		let promptText: string;
		if (!textSource) {
			promptText = SOURCE_CONTEXT_TURN_PREFIX_SUMMARIZATION_PROMPT;
		} else {
			const conversationText = serializeSummarizationInput(textSource.source, textSource.messages);
			promptText = `# Conversation\n${conversationText}\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}`;
		}

		response = await completeSummarization(
			model,
			buildSummarizationContext(promptText, sourceContext),
			createSummarizationOptions(
				model,
				maxTokens,
				apiKey,
				headers,
				env,
				signal,
				thinkingLevel,
				extraBody,
				sessionId,
				sourceContext ? cacheFriendly?.requestOptions : undefined,
				sourceContext ? "short" : undefined,
			),
			streamFn,
			retry,
			callbacks,
			summarizationMaxDurationMs,
			"prefix",
		);
		if (!isContextOverflow(response, model.contextWindow)) break;
		if (!textSource) {
			// The native context was refused; the text request is smaller and carries no images (senpi#9482).
			sourceContext = undefined;
			textSource = await prepareTextSource();
			continue;
		}
		if (model.contextWindow <= 0) break;
		overflowAttempts += 1;
		const elapsedMs = Date.now() - overflowStartedAt;
		const shrunk = allowOverflowRetry(overflowAttempts, elapsedMs)
			? shrinkSummarizationInputForOverflowRetry(textSource.messages, model.contextWindow, promptTokens)
			: undefined;
		if (shrunk === undefined) throw new SummarizationOverflowExhaustedError(overflowAttempts, elapsedMs);
		textSource = { ...textSource, messages: shrunk };
	}

	const failure = getSummarizationFailure(response, "Turn prefix summarization");
	if (failure) throw new Error(failure, { cause: response.errorMessage });
	if (response.content.some((block) => block.type === "toolCall")) {
		throw new Error("Turn prefix summarization attempted to call a tool");
	}

	return {
		text: contentTextForSummary(response.content),
		usage: response.usage,
	};
}
