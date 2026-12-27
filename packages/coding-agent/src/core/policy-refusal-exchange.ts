import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isClassifierRefusal } from "@earendil-works/pi-ai";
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
			turnEnded = message.stopReason !== "toolUse";
		} else if (message.role === "compactionSummary") {
			// What the summary replaced has ended; a wake kept right behind it is the input of its own turn.
			turnEnded = true;
		}
	}
	turns.push({ start, end: messages.length, refused });
	return turns;
}

/** The wakes that opened the turn at `start`: several can be delivered as one input. */
function inputEnd(messages: readonly AgentMessage[], start: number): number {
	let end = start;
	while (messages[end]?.role === "custom") end++;
	return end;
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
		const answered = inputEnd(messages, turn.start);
		for (let index = turn.start; index < turn.end; index++) {
			const message = messages[index];
			if (message && (index < answered || isExchangeMessage(message))) indexes.add(index);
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
export function refusedExchangeEdits(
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
