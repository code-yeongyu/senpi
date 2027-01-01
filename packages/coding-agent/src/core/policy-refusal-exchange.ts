import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, isClassifierRefusal } from "@earendil-works/pi-ai";
import { ENVIRONMENT_CONTEXT_MESSAGE_TYPE } from "./environment-context.ts";
import type { ContextEditEntryDraft } from "./extensions/types.ts";
import { HELD_INPUT_ENTRY } from "./held-inputs.ts";
import { MODEL_SWITCH_MARKER_TYPE } from "./model-switch-marker.ts";
import { POLICY_REFUSAL_ENTRY } from "./policy-refusal-entry.ts";
import { isRefusedToolResult, REFUSED_TOOL_RESULT, UNCERTAIN_TOOL_RESULT } from "./refused-tool-result.ts";
import type { SessionEntry } from "./session-manager.ts";
import { STOP_RESUME_CUSTOM_TYPE } from "./stop-resume-directive.ts";

/**
 * The entries that were in a declined request, got one more and have no answer yet. They are read from the recorded
 * refusal, so a reopened session and a compaction know them too.
 */
export function waitingRefusedInputs(path: readonly SessionEntry[]): ReadonlySet<string> {
	const omitted = new Set<string>();
	// Before this record existed, only the removal of the declined reply shows a refusal: what an extension or the
	// engine had sent ahead of it, back to the last answer, was in that request.
	const unrecorded = new Set<string>();
	let refusedBefore = false;
	for (let index = path.length - 1; index >= 0; index--) {
		const entry = path[index];
		if (entry.type === "context_edit" && entry.replacement === null) omitted.add(entry.targetId);
		if (entry.type === "message" && entry.message.role === "assistant") {
			const { stopReason } = entry.message;
			if ((stopReason === "stop" || stopReason === "length") && !isClassifierRefusal(entry.message)) break;
			refusedBefore ||= omitted.has(entry.id);
		}
		if (
			refusedBefore &&
			entry.type === "custom_message" &&
			entry.customType !== ENVIRONMENT_CONTEXT_MESSAGE_TYPE &&
			!omitted.has(entry.id)
		)
			unrecorded.add(entry.id);
		if (entry.type !== "custom" || entry.customType !== POLICY_REFUSAL_ENTRY) continue;
		const data = entry.data;
		if (typeof data !== "object" || data === null || !("waitingEntryIds" in data)) continue;
		if (Array.isArray(data.waitingEntryIds))
			return new Set(data.waitingEntryIds.filter((id): id is string => typeof id === "string"));
	}
	return unrecorded;
}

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

export interface RefusalToolBatch {
	closed: boolean;
	readonly inputs: Set<string>;
	readonly executed: Set<string>;
	readonly skipped: Set<string>;
	readonly terminated: Set<string>;
	readonly steering: Set<string>;
}

function humanMessage(message: AgentMessage | undefined): boolean {
	if (message?.role !== "custom") return message?.role === "user";
	return (
		message.customType === HELD_INPUT_ENTRY || (message.customType === STOP_RESUME_CUSTOM_TYPE && message.display)
	);
}

/** Only the current batch and the steering that joined it belong to this request. */
function toolRequestEdits(
	messages: readonly AgentMessage[],
	entryIdOf: (message: AgentMessage) => string | undefined,
	batch: RefusalToolBatch,
) {
	const refusal = messages.at(-1);
	const edits: ContextEditEntryDraft[] = [];
	const removed: string[] = [];
	for (const message of messages) {
		if (message.role === "custom" && message.customType === MODEL_SWITCH_MARKER_TYPE) continue;
		if (message.role === "toolResult") {
			if (batch.skipped.has(message.toolCallId)) continue;
			// A refusal of the continuation has no new output to remove.
			if (isRefusedToolResult(message.content)) continue;
		}
		if (message.role !== "toolResult" && message.role !== "user" && message.role !== "custom" && message !== refusal)
			continue;
		const targetId = entryIdOf(message);
		// Without an entry for every input we cannot safely continue.
		if (!targetId) return { edits: [], input: newestTurnInput(messages), removed: "" };
		const result = message.role === "toolResult";
		const replacement = result
			? {
					content: batch.executed.has(message.toolCallId) ? REFUSED_TOOL_RESULT : UNCERTAIN_TOOL_RESULT,
				}
			: null;
		edits.push({ type: "context_edit", targetId, replacement });
		if (message === refusal) continue;
		const kind = result
			? `tool result from ${message.toolName}`
			: humanMessage(message)
				? "user message"
				: message.role === "custom" && message.customType.startsWith("senpi-monitor:")
					? "monitor notice"
					: "automatic message";
		removed.push(`${kind} (entry ${targetId})`);
	}
	const description = removed.join(", ");
	return { edits, input: description, removed: description };
}

export function policyRefusalRemoval(
	history: readonly AgentMessage[],
	entryIdOf: (message: AgentMessage) => string | undefined,
	batch: RefusalToolBatch | undefined,
) {
	let messages = history;
	if (batch) {
		// A directive appended after the provider stopped was never part of its request.
		const end = history.findLastIndex((message) => message.role === "assistant");
		const refusal = history[end];
		if (refusal?.role !== "assistant" || !isClassifierRefusal(refusal)) return { edits: [], input: "", removed: "" };
		messages = history.slice(0, end + 1);
		// A retry may have a new run and an earlier failed attempt in the transcript.
		const previous = messages.findLastIndex(
			(message, index) => index < end && message.role === "assistant" && message.stopReason !== "error",
		);
		const request = messages.slice(previous + 1);
		const results = request.filter((message) => message.role === "toolResult");
		if (results.length > 0) {
			const after = request.slice(request.lastIndexOf(results[results.length - 1]) + 1);
			// A prompt after Stop opens a new turn. Steering travels with the results.
			const newTurn = after.some(
				(message) => humanMessage(message) && !batch.steering.has(entryIdOf(message) ?? ""),
			);
			if (!batch.closed && !newTurn && !results.every((result) => batch.terminated.has(result.toolCallId))) {
				return toolRequestEdits(request.slice(request.indexOf(results[0])), entryIdOf, batch);
			}
			messages = after;
		}
		// A session can start with shell output before its first wake. That output did not open the request.
		const shell = messages.findLastIndex((message) => message.role === "bashExecution");
		if (shell >= 0 && messages[shell + 1]?.role === "custom" && !messages.slice(0, shell).some(isExchangeMessage)) {
			messages = messages.slice(shell + 1);
		}
	}
	const start = turnsOf(messages).at(-1)?.start ?? 0;
	const input = messages[start];
	const edits = refusedExchangeEdits(messages, entryIdOf);
	// The transcript gives each user message a turn. A single provider request can carry several of them.
	if (batch && batch.inputs.size > 1) {
		const group = messages.flatMap((message) => {
			if (message.role !== "user" && message.role !== "custom") return [];
			const id = entryIdOf(message);
			return id && batch.inputs.has(id) ? [{ id, message }] : [];
		});
		if (group.length > 1) {
			const omitted = new Set(edits.map((edit) => edit.targetId));
			for (const { id } of group) {
				if (!omitted.has(id)) edits.push({ type: "context_edit", targetId: id, replacement: null });
			}
			return {
				edits,
				input: JSON.stringify(group.map(({ message }) => newestTurnInput([message]))),
				removed: group
					.map(
						({ id, message }) =>
							(humanMessage(message) ? "user message" : "automatic message") + " (entry " + id + ")",
					)
					.join(", "),
			};
		}
	}
	// A directive can open the turn a person's held input runs in. Name the person's message then.
	const named = messages.slice(start).find(humanMessage) ?? input;
	const id = named && entryIdOf(named);
	const kind = humanMessage(named) ? "the latest user message" : "the latest automatic message";
	const omitted = new Set(edits.map((edit) => edit.targetId));
	const names = input?.role === "assistant" ? [] : [`${kind}${id ? ` (entry ${id})` : ""}`];
	// Deliveries and earlier inputs can leave with it: a person has to see every one.
	for (const message of batch ? messages : []) {
		const other = entryIdOf(message);
		if (other === undefined || other === id || !omitted.has(other)) continue;
		if (humanMessage(message)) names.push(`user message (entry ${other})`);
		else if (message.role === "custom" && message.display) names.push(`automatic message (entry ${other})`);
	}
	return { edits, input: newestTurnInput(messages), removed: names.join(", ") };
}
