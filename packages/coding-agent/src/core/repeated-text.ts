import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { copyContextProvenance, dropFailedAssistantTurns, type InputContent } from "@earendil-works/pi-ai";

/**
 * A stretch of a message's first text block that another message may carry as well. A tool result or custom message
 * lists its stretches in ascending order under `details.repeatableText`.
 */
export interface RepeatableText {
	/** Names what the text came from, in words the model can match to the earlier message: "eval cell abc". */
	readonly source: string;
	readonly start: number;
	readonly length: number;
}

type DeclaringMessage = Extract<AgentMessage, { role: "custom" | "toolResult" }>;

/**
 * Send a declared text once per request: a later copy becomes a line naming its source. The session keeps every copy,
 * and only an identical text of an earlier message in `messages` counts, so a request that lost the earlier message
 * (compaction, another branch, a dropped failed turn, a cleared result) carries the later copy in full.
 */
export function projectRepeatedText(messages: AgentMessage[]): AgentMessage[] {
	if (!someSourceDeclaredTwice(messages)) return messages;
	const sent = new Set(dropFailedAssistantTurns(messages));
	const shown = new Map<string, Set<string>>();
	return messages.map((message) => (sent.has(message) ? projectMessage(message, shown) : message));
}

function someSourceDeclaredTwice(messages: readonly AgentMessage[]): boolean {
	const sources = new Set<string>();
	for (const message of messages) {
		for (const { source } of declaredTexts(message)) {
			if (sources.has(source)) return true;
			sources.add(source);
		}
	}
	return false;
}

function projectMessage(message: AgentMessage, shown: Map<string, Set<string>>): AgentMessage {
	const declared = declaredTexts(message);
	if (declared.length === 0 || !isDeclaring(message)) return message;
	const text = firstText(message);
	if (text === undefined) return message;
	let projected = "";
	let copied = 0;
	for (const { source, start, length } of declared) {
		const end = start + length;
		if (start < copied || end > text.length) continue;
		const stretch = text.slice(start, end);
		const earlier = shown.get(source) ?? new Set<string>();
		shown.set(source, earlier);
		const pointer = `[Same output as shown above for ${source}; not repeated.]`;
		if (earlier.has(stretch) && pointer.length < length) {
			projected += text.slice(copied, start) + pointer;
			copied = end;
		}
		earlier.add(stretch);
	}
	return copied === 0 ? message : withFirstText(message, projected + text.slice(copied));
}

function isDeclaring(message: AgentMessage): message is DeclaringMessage {
	return message.role === "custom" || message.role === "toolResult";
}

/** `details` comes back from the session file, so its shape is checked here. */
function declaredTexts(message: AgentMessage): readonly RepeatableText[] {
	if (!isDeclaring(message)) return [];
	const details: unknown = message.details;
	if (typeof details !== "object" || details === null || !("repeatableText" in details)) return [];
	return Array.isArray(details.repeatableText) ? details.repeatableText.filter(isRepeatableText) : [];
}

function isRepeatableText(value: unknown): value is RepeatableText {
	if (typeof value !== "object" || value === null) return false;
	if (!("source" in value && "start" in value && "length" in value)) return false;
	return typeof value.source === "string" && isOffset(value.start) && isOffset(value.length);
}

function isOffset(value: unknown): boolean {
	return Number.isInteger(value) && Number(value) >= 0;
}

function firstText(message: DeclaringMessage): string | undefined {
	if (typeof message.content === "string") return message.content;
	const block = message.content[0];
	return block?.type === "text" ? block.text : undefined;
}

function withFirstText(message: DeclaringMessage, text: string): AgentMessage {
	const replaced = <T extends InputContent>(content: readonly T[]): T[] =>
		content.map((block, index) => (index === 0 && block.type === "text" ? { ...block, text } : block));
	if (message.role === "toolResult") {
		return copyContextProvenance(message, { ...message, content: replaced(message.content) });
	}
	const content = typeof message.content === "string" ? text : replaced(message.content);
	return copyContextProvenance(message, { ...message, content });
}
