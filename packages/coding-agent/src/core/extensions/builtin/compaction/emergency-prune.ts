import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { inheritSessionContextEntryId } from "../../../session-manager.ts";
import {
	estimateTotalTokens,
	pruneOldMessagesToBudget,
	SUMMARIZATION_INPUT_BUDGET_RATIO,
} from "../../../compaction/overflow-retry.ts";
import * as truncation from "./tool-truncation.ts";

const EMERGENCY_CONTEXT_TARGET_RATIO = 0.95;
const EMERGENCY_CONTEXT_RELEASE_RATIO = 0.85;
export function pruneToolResults(messages: AgentMessage[], contextWindow: number, budgetRatio: number): AgentMessage[] {
	const toolResults = messages
		.filter((message) => message.role === "toolResult")
		.map((message) => ({ content: message.content, details: undefined }));
	if (toolResults.length === 0) return messages;

	const prunedResults = truncation.prePruneToolOutputsToBudget(toolResults, contextWindow * budgetRatio);
	let resultIndex = 0;
	return messages.map((message) => {
		if (message.role !== "toolResult") return message;
		const pruned = prunedResults[resultIndex];
		resultIndex++;
		return pruned ? inheritSessionContextEntryId({ ...message, content: pruned.content }, message) : message;
	});
}

/**
 * Shortens tool results in a summary's input from the oldest on, and only until the whole input fits `targetTokens`, the
 * budget `boundSummarizationInput` enforces next by dropping whole messages (senpi#9716). Not for live requests: there
 * every new result would move the point up to which they are shortened, and with it rewrite the cached prompt.
 */
export function shortenOldestToolResults(messages: AgentMessage[], targetTokens: number): AgentMessage[] {
	let total = estimateTotalTokens(messages);
	if (total <= targetTokens) return messages;
	const shortened = [...messages];
	for (const shorten of [truncation.cutToHeadAndTail, truncation.reduceMarkedTextToMarker]) {
		for (const [index, message] of shortened.entries()) {
			if (message.role !== "toolResult") continue;
			const { content } = shorten({ content: message.content, details: undefined });
			if (content === message.content) continue;
			const shorter = inheritSessionContextEntryId({ ...message, content }, message);
			shortened[index] = shorter;
			total += estimateTotalTokens([shorter]) - estimateTotalTokens([message]);
			if (total <= targetTokens) return shortened;
		}
	}
	return shortened;
}

function truncateContextMessages(messages: AgentMessage[]): AgentMessage[] {
	const toolResults = messages
		.filter((message) => message.role === "toolResult")
		.map((message) => ({ content: message.content, details: undefined }));
	if (toolResults.length === 0) return messages;

	const truncatedResults = truncation.truncateOversizedToolResults(toolResults);
	let resultIndex = 0;
	return messages.map((message) => {
		if (message.role !== "toolResult") return message;
		const truncated = truncatedResults[resultIndex];
		resultIndex++;
		return truncated ? inheritSessionContextEntryId({ ...message, content: truncated.content }, message) : message;
	});
}

/**
 * Sticky engage/release state for {@link hardLimitEmergencyPrune}. Callers that
 * issue many requests for one session share a single latch so the emitted context
 * shape stays stable while the estimate hovers around the engage threshold.
 */

export interface EmergencyPruneLatch {
	engaged: boolean;
}

export function createEmergencyPruneLatch(): EmergencyPruneLatch {
	return { engaged: false };
}

export function hardLimitEmergencyPrune(
	messages: AgentMessage[],
	contextWindow: number,
	latch?: EmergencyPruneLatch,
): {
	messages: AgentMessage[];
	needsAggressiveCompaction: boolean;
} {
	const targetTokens = Math.floor(contextWindow * EMERGENCY_CONTEXT_TARGET_RATIO);
	const releaseTokens = Math.floor(contextWindow * EMERGENCY_CONTEXT_RELEASE_RATIO);
	const totalTokens = estimateTotalTokens(messages);
	// Without a latch this keeps the historical single-threshold behaviour.
	const engaged = latch
		? latch.engaged
			? totalTokens > releaseTokens
			: totalTokens > targetTokens
		: totalTokens > targetTokens;
	if (latch) latch.engaged = engaged;
	if (!engaged) {
		return { messages, needsAggressiveCompaction: false };
	}
	const noLlmPruned = truncateContextMessages(
		pruneToolResults(messages, contextWindow, SUMMARIZATION_INPUT_BUDGET_RATIO),
	);
	if (estimateTotalTokens(noLlmPruned) <= targetTokens) {
		return { messages: noLlmPruned, needsAggressiveCompaction: false };
	}
	return {
		messages: pruneOldMessagesToBudget(noLlmPruned, targetTokens),
		needsAggressiveCompaction: true,
	};
}
