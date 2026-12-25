import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { cjkExtraChars, estimateWireTokens } from "./wire-tokens.ts";

/**
 * Overflow-retry policy for summarization requests (issue #650).
 *
 * When the provider verdicts a completed summarization response as context
 * overflow, retrying with a slightly smaller input is correct — but the
 * historical loop removed exactly one history item per FULL billed attempt,
 * so a session whose summarization input exceeded the real window wedged on
 * "Compacting..." for the length of its history (observed: ~48 minutes and
 * ~13.5M billed tokens on gpt-5.6-sol). Every knob below exists to keep the
 * worst case small and observable:
 *
 * - the summarization input is pre-sized before the first attempt;
 * - each retry halves the estimated input instead of dropping one item;
 * - retries stop at a hard attempt cap and a cumulative wall-clock budget;
 * - exhaustion throws a typed error the deterministic fallback can classify.
 */

const MAX_SUMMARIZATION_OVERFLOW_RETRIES = 3;

/**
 * Tokens of text exactly as it is sent (a serialized summary input): chars/4 plus the same CJK correction as the
 * per-message estimate, so a fit check and the bound agree on CJK-heavy input (senpi#4079).
 */
export function estimateSerializedTokens(text: string): number {
	return Math.ceil((text.length + cjkExtraChars(text)) / 4);
}

/**
 * Cumulative wall-clock budget across all overflow retries of one compaction
 * run. Twice the per-attempt stream budget: a slow provider may consume the
 * per-attempt watchdog on each attempt, and the retry loop must still end
 * well inside one user's patience.
 */
const SUMMARIZATION_OVERFLOW_TOTAL_BUDGET_MS = 240_000;

/** Fraction of the context window the summarization input may occupy. */
export const SUMMARIZATION_INPUT_BUDGET_RATIO = 0.6;

/** Floor for the history budget after reserving space for the prompt. */
const MIN_HISTORY_BUDGET_TOKENS = 256;

export class SummarizationOverflowExhaustedError extends Error {
	readonly attempts: number;
	readonly elapsedMs: number;

	constructor(attempts: number, elapsedMs: number) {
		super(
			`Compaction summary request exceeded the context window after ${attempts} overflow ` +
				`${attempts === 1 ? "retry" : "retries"} over ${Math.round(elapsedMs / 1000)}s`,
		);
		this.name = "SummarizationOverflowExhaustedError";
		this.attempts = attempts;
		this.elapsedMs = elapsedMs;
	}
}

export function estimateTotalTokens(messages: AgentMessage[]): number {
	let total = 0;
	for (const message of messages) total += estimateWireTokens(message);
	return total;
}

function getToolCallIds(message: AgentMessage): Set<string> {
	const ids = new Set<string>();
	if (message.role !== "assistant") return ids;
	for (const block of message.content) {
		if (block.type === "toolCall") ids.add(block.id);
	}
	return ids;
}

function findLastUserLikeIndex(messages: AgentMessage[]): number {
	for (let index = messages.length - 1; index >= 0; index--) {
		const role = messages[index]?.role;
		if (role === "user" || role === "bashExecution") return index;
	}
	return messages.length;
}

function estimateAllWireTokens(messages: readonly AgentMessage[]): { tokens: number[]; total: number } {
	const tokens = new Array<number>(messages.length);
	let total = 0;
	for (let index = 0; index < messages.length; index++) {
		const tokensForMessage = estimateWireTokens(messages[index]);
		tokens[index] = tokensForMessage;
		total += tokensForMessage;
	}
	return { tokens, total };
}

function indexToolResults(messages: readonly AgentMessage[]): Map<string, number[]> {
	const resultsById = new Map<string, number[]>();
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message.role !== "toolResult") continue;
		const results = resultsById.get(message.toolCallId);
		if (results) results.push(index);
		else resultsById.set(message.toolCallId, [index]);
	}
	return resultsById;
}

/** Removes one assistant tool call and every matching tool result, returning its token cost. */
function removeAssistantToolPair(
	messages: readonly AgentMessage[],
	tokens: readonly number[],
	alive: Uint8Array,
	assistantIndex: number,
	resultsById: ReadonlyMap<string, readonly number[]>,
): number {
	alive[assistantIndex] = 0;
	let removedTokens = tokens[assistantIndex];
	for (const id of getToolCallIds(messages[assistantIndex])) {
		const results = resultsById.get(id);
		if (!results) continue;
		for (const resultIndex of results) {
			if (alive[resultIndex] === 0) continue;
			alive[resultIndex] = 0;
			removedTokens += tokens[resultIndex];
		}
	}
	return removedTokens;
}

function collectAlive(messages: readonly AgentMessage[], alive: Uint8Array, skip = 0): AgentMessage[] {
	const kept: AgentMessage[] = [];
	let skipped = 0;
	for (let index = 0; index < messages.length; index++) {
		if (alive[index] === 0) continue;
		if (skipped < skip) {
			skipped++;
			continue;
		}
		kept.push(messages[index]);
	}
	return kept;
}

export function pruneOldMessagesToBudget(messages: AgentMessage[], targetTokens: number): AgentMessage[] {
	const { tokens, total: initialTotal } = estimateAllWireTokens(messages);
	if (initialTotal <= targetTokens) return messages;
	let total = initialTotal;
	const boundary = findLastUserLikeIndex(messages);
	const alive = new Uint8Array(messages.length).fill(1);
	const resultsById = indexToolResults(messages);
	let removed = false;
	// One forward pass removes the same oldest tool groups the restarting scan did, without recounting.
	for (let index = 0; index < boundary && total > targetTokens; index++) {
		if (alive[index] === 0) continue;
		const message = messages[index];
		if (message.role === "toolResult") {
			alive[index] = 0;
			removed = true;
			total -= tokens[index];
			continue;
		}
		if (message.role !== "assistant" || getToolCallIds(message).size === 0) continue;
		total -= removeAssistantToolPair(messages, tokens, alive, index, resultsById);
		removed = true;
	}
	if (total <= targetTokens) return removed ? collectAlive(messages, alive) : messages;
	// No old tool groups remain. Removing a plain prefix cannot expose another group.
	let cut = 0;
	for (let index = 0; index < boundary && total > targetTokens; index++) {
		if (alive[index] === 0) continue;
		total -= tokens[index];
		cut++;
	}
	if (cut === 0 && !removed) return messages;
	return collectAlive(messages, alive, cut);
}

/** Estimated-token budget for the history portion of a summarization request. */
export function summarizationHistoryBudget(contextWindow: number, promptTokens: number): number {
	return Math.max(
		MIN_HISTORY_BUDGET_TOKENS,
		Math.floor(contextWindow * SUMMARIZATION_INPUT_BUDGET_RATIO) - promptTokens,
	);
}

/** Shortest request text a truncation keeps, so the summary still sees what was asked. */
const TRUNCATED_REQUEST_MIN_CHARS = 200;

const TRUNCATION_NOTE = /\n\n\[\.\.\. (\d+) more characters truncated\]$/;

/** The cuttable text of a request: a user message's text, or a shell command's output. */
function requestText(request: AgentMessage): string | undefined {
	if (request.role === "bashExecution") return request.output;
	if (request.role !== "user") return undefined;
	return typeof request.content === "string"
		? request.content
		: request.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}

/** A request cut by the bound -> the message it was cut from, so a serializer can place the copy (senpi#4079). */
const cutOrigins = new WeakMap<AgentMessage, AgentMessage>();

/** The source message `message` was cut from, or `message` itself when it was never cut. */
export function summarizationInputOrigin(message: AgentMessage): AgentMessage {
	return cutOrigins.get(message) ?? message;
}

/** `request` with its cuttable text replaced; a shell command keeps its command line. */
function withRequestText(request: AgentMessage, text: string): AgentMessage {
	if (request.role === "bashExecution") return { ...request, output: text };
	if (request.role === "user") return { ...request, content: text };
	return request;
}

/**
 * When the turn's request alone is over the budget, keep it but cut its text to fit (images and other non-text
 * blocks go with the cut), so a giant pasted prompt or shell output still compacts instead of exhausting every retry
 * (senpi#4079). Returns undefined when the request is within the budget or too short to cut.
 */
function truncateRequestToBudget(messages: AgentMessage[], targetTokens: number): AgentMessage[] | undefined {
	const requestIndex = findLastUserLikeIndex(messages);
	const request = messages[requestIndex];
	const fullText = request === undefined ? undefined : requestText(request);
	if (request === undefined || fullText === undefined) return undefined;
	const requestTokens = estimateWireTokens(request);
	if (requestTokens <= targetTokens) return undefined;
	// A request cut by an earlier retry carries its note; fold that count into the new one instead of nesting notes.
	const earlierCut = TRUNCATION_NOTE.exec(fullText);
	const text = earlierCut ? fullText.slice(0, earlierCut.index) : fullText;
	const alreadyCut = earlierCut ? Number(earlierCut[1]) : 0;
	if (text.length <= TRUNCATED_REQUEST_MIN_CHARS) return undefined;
	const available = Math.max(0, targetTokens - (estimateTotalTokens(messages) - requestTokens));
	// The cut ratio is measured on the text alone: images never reach the serialized summary input, so their
	// estimated weight must not deepen the cut.
	const textTokens = Math.max(1, estimateWireTokens(withRequestText(request, text)));
	let keep = Math.min(
		text.length - 1,
		Math.max(TRUNCATED_REQUEST_MIN_CHARS, Math.floor((text.length * available) / textTokens)),
	);
	for (;;) {
		const truncated = withRequestText(
			request,
			`${text.slice(0, keep)}\n\n[... ${text.length - keep + alreadyCut} more characters truncated]`,
		);
		cutOrigins.set(truncated, summarizationInputOrigin(request));
		if (estimateWireTokens(truncated) <= available || keep <= TRUNCATED_REQUEST_MIN_CHARS)
			return messages.map((message, index) => (index === requestIndex ? truncated : message));
		keep = Math.max(TRUNCATED_REQUEST_MIN_CHARS, Math.floor(keep * 0.8));
	}
}

/**
 * Summarization input only: drop the oldest history first, then, when the last turn alone is still over the budget,
 * its oldest tool steps. The turn's request is kept and a tool call never loses its result (senpi#4079). Live context
 * pruning keeps using `pruneOldMessagesToBudget`, which never touches the last turn.
 */
function pruneSummarizationInputToBudget(messages: AgentMessage[], targetTokens: number): AgentMessage[] {
	const pruned = pruneOldMessagesToBudget(messages, targetTokens);
	const { tokens, total: initialTotal } = estimateAllWireTokens(pruned);
	if (initialTotal <= targetTokens) return pruned;
	let total = initialTotal;
	const boundary = findLastUserLikeIndex(pruned);
	const alive = new Uint8Array(pruned.length).fill(1);
	const resultsById = indexToolResults(pruned);
	let removed = false;
	for (let index = boundary + 1; index < pruned.length && total > targetTokens; index++) {
		const message = pruned[index];
		if (message.role !== "assistant" || getToolCallIds(message).size === 0) continue;
		total -= removeAssistantToolPair(pruned, tokens, alive, index, resultsById);
		removed = true;
	}
	return removed ? collectAlive(pruned, alive) : pruned;
}

/**
 * Pre-size the summarization input before the first billed attempt: oldest
 * history first, then the last turn's oldest tool steps; when the turn's
 * request alone is still over the budget, its text is cut to fit. A fitting
 * input passes through untouched.
 */
export function boundSummarizationInput(
	messages: AgentMessage[],
	contextWindow: number,
	promptTokens: number,
): AgentMessage[] {
	const budget = summarizationHistoryBudget(contextWindow, promptTokens);
	const pruned = pruneSummarizationInputToBudget(messages, budget);
	// Without a user-like request (a turn that starts with a custom or summary
	// entry) pruning can remove everything; the newest message is kept so the
	// summary never runs on an empty conversation.
	if (pruned.length === 0) return messages.slice(-1);
	if (estimateTotalTokens(pruned) <= budget) return pruned;
	return truncateRequestToBudget(pruned, budget) ?? pruned;
}

/**
 * Shrink for the next overflow retry. Halving the estimated input converges
 * in O(log n) retries instead of the historical one-item-per-attempt O(n),
 * where each attempt was a full billed summarization stream.
 */
export function shrinkSummarizationInputForOverflowRetry(
	messages: AgentMessage[],
	contextWindow: number,
	promptTokens: number,
): AgentMessage[] | undefined {
	const budget = summarizationHistoryBudget(contextWindow, promptTokens);
	const halfTokens = Math.floor(estimateTotalTokens(messages) / 2);
	const target = Math.min(halfTokens, budget);
	// A lone message is never pruned away: an over-target request is cut instead, anything else gives up.
	if (messages.length <= 1) return truncateRequestToBudget(messages, target);
	const shrunk = pruneSummarizationInputToBudget(messages, target);
	if (shrunk.length < messages.length) return shrunk;
	// Nothing prunable is left: what remains after the request is plain replies
	// (or orphaned results and custom entries). Still drop one so the retry differs from the rejected
	// attempt instead of re-billing an identical one; the oldest one after the
	// request goes before the request itself (senpi#4079).
	const boundaryIndex = findLastUserLikeIndex(messages);
	if (boundaryIndex < messages.length - 1) return messages.filter((_message, index) => index !== boundaryIndex + 1);
	return messages.slice(1);
}

/**
 * Decide whether another billed overflow retry is allowed. The attempt cap and
 * the cumulative budget are both checked BEFORE scheduling a new request: an
 * attempt that consumed the whole per-attempt watchdog must not be followed by
 * another equally expensive one once the total budget is spent.
 */
export function allowOverflowRetry(attempts: number, elapsedMs: number): boolean {
	return attempts < MAX_SUMMARIZATION_OVERFLOW_RETRIES && elapsedMs < SUMMARIZATION_OVERFLOW_TOTAL_BUDGET_MS;
}
