import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, isClassifierRefusal } from "@earendil-works/pi-ai";
import type { ContextEditEntryDraft } from "./extensions/types.ts";

function isExchangeMessage(message: AgentMessage): boolean {
	return message.role === "user" || message.role === "assistant" || message.role === "toolResult";
}

/**
 * Whether `message` opens a turn. A person's message always does. A message an extension sent does once the turn before
 * it has ended: that is a wake, such as a finished job's notice (senpi#9847). Inside a turn it only accompanies the turn.
 */
function opensTurn(message: AgentMessage, turnEnded: boolean): boolean {
	if (message.role === "user") return true;
	return message.role === "custom" && turnEnded;
}

/**
 * Whether `message` ends its turn. An error or an abort without any content answered nothing: nobody knows yet whether
 * the provider accepts that input, so a wake behind it joins the same turn (senpi#7989).
 */
function answers(message: AssistantMessage): boolean {
	if (message.stopReason === "toolUse") return false;
	if (message.stopReason !== "error" && message.stopReason !== "aborted") return true;
	return isClassifierRefusal(message) || message.content.some((part) => part.type !== "text" || part.text !== "");
}

interface Turn {
	readonly start: number;
	readonly end: number;
	readonly refused: boolean;
}

function turnsOf(messages: readonly AgentMessage[]): Turn[] {
	const turns: Turn[] = [];
	let start = 0;
	let refused = false;
	let turnEnded = false;
	for (const [index, message] of messages.entries()) {
		if (opensTurn(message, turnEnded)) {
			turns.push({ start, end: index, refused });
			start = index;
			refused = false;
			turnEnded = false;
		} else if (message.role === "assistant") {
			refused ||= isClassifierRefusal(message);
			turnEnded = answers(message);
		} else if (message.role === "compactionSummary") {
			// What the summary replaced has ended; a wake kept right behind it is the input of its own turn.
			turnEnded = true;
		}
	}
	turns.push({ start, end: messages.length, refused });
	return turns;
}

/**
 * Indexes of every message in a turn a provider policy refusal ended: from the input that started the turn to the
 * next input, tool calls together with their results. Replaying the refused input makes every later request refused
 * again, on any model (senpi#7989), so no request, compaction or summary may carry it. The refusal is recognized from
 * the recorded message alone, so a session written before the refusal was marked recovers on load.
 */
export function refusedTurnIndexes(messages: readonly AgentMessage[]): ReadonlySet<number> {
	const indexes = new Set<number>();
	for (const turn of turnsOf(messages)) {
		if (!turn.refused) continue;
		// Wakes are input while nothing has answered: at the start of their turn, and behind an unanswered one.
		let wakesAreInput = messages[turn.start]?.role === "custom";
		for (let index = turn.start; index < turn.end; index++) {
			const message = messages[index];
			if (!message) continue;
			if (message.role === "assistant") wakesAreInput = message.stopReason !== "toolUse" && !answers(message);
			else if (message.role !== "custom") wakesAreInput = false;
			if (isExchangeMessage(message) || (message.role === "custom" && wakesAreInput)) indexes.add(index);
		}
	}
	return indexes;
}

/** The text of the input that opened the newest turn, for telling two refused inputs apart. */
export function newestTurnInput(messages: readonly AgentMessage[]): string {
	const start = turnsOf(messages).at(-1)?.start ?? 0;
	const input = messages[start];
	if (input?.role !== "user" && input?.role !== "custom") return "";
	if (typeof input.content === "string") return input.content;
	return input.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/**
 * The recorded `context_edit` marking each refused-turn message out of model context; the transcript keeps them. The
 * first user message a compaction carries, right before its summary, has no entry of its own to edit (senpi#9847).
 */
function refusedExchangeEdits(
	messages: readonly AgentMessage[],
	entryIdOf: (message: AgentMessage) => string | undefined,
): ContextEditEntryDraft[] {
	return [...refusedTurnIndexes(messages)].flatMap((index) => {
		const message = messages[index];
		const carried = messages[index + 1]?.role === "compactionSummary";
		const targetId = message === undefined || carried ? undefined : entryIdOf(message);
		return targetId === undefined ? [] : [{ type: "context_edit", targetId, replacement: null }];
	});
}

/**
 * A tool request already accepted the person's input. If the next request ends in a refusal,
 * remove the new results with their calls. Keep wake turns and incomplete batches indivisible.
 */
export function policyRefusalRemoval(
	messages: readonly AgentMessage[],
	entryIdOf: (message: AgentMessage) => string | undefined,
	recover: boolean,
) {
	const start = turnsOf(messages).at(-1)?.start ?? 0;
	const input = messages[start];
	const last = messages.at(-1);
	if (recover && input?.role === "user" && last?.role === "assistant" && isClassifierRefusal(last)) {
		let callIndex = messages.length - 2;
		while (messages[callIndex]?.role === "toolResult") callIndex--;
		const call = messages[callIndex];
		if (callIndex > start && call?.role === "assistant" && call.stopReason === "toolUse") {
			const results = messages.slice(callIndex + 1, -1).filter((message) => message.role === "toolResult");
			const calls = call.content.filter((part) => part.type === "toolCall");
			const edits = refusedExchangeEdits(messages.slice(callIndex), entryIdOf);
			if (
				results.length > 0 &&
				results.length === calls.length &&
				calls.every((part) => results.some((result) => result.toolCallId === part.id)) &&
				edits.length === results.length + 2
			) {
				const names = results.map((result) => `${result.toolName} (entry ${entryIdOf(result)})`).join(", ");
				return {
					edits,
					input: `tool-result:${names}`,
					removed: `tool result${results.length === 1 ? "" : "s"} from ${names} and the corresponding call`,
				};
			}
		}
	}

	const edits = refusedExchangeEdits(messages, entryIdOf);
	const id = input && entryIdOf(input);
	const kind = input?.role === "user" ? "the latest user message" : "the latest automatic message";
	return {
		edits,
		input: newestTurnInput(messages),
		removed: `${kind}${id ? ` (entry ${id})` : ""}`,
	};
}
