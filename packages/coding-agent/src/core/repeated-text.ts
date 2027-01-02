import type { InputContent, JsonValue, Message } from "@earendil-works/pi-ai";

/**
 * A stretch of one of a message's text blocks that another message may carry as well. A tool result or custom message
 * lists its stretches, all of one block, in ascending order under `details.repeatableText`.
 */
export interface RepeatableText {
	/** Names what the text came from, in words the model can match to the earlier message: "eval cell abc". */
	readonly source: string;
	readonly start: number;
	readonly length: number;
	/** Index of the content block; the first when absent. */
	readonly block?: number;
}

type DeclaringMessage = Extract<Message, { role: "user" | "toolResult" }>;

/**
 * Send a declared text once per request: a later copy becomes a line naming its source. Only an identical text of an
 * earlier message in `messages` counts, so a request that lost the earlier message carries the later copy in full.
 *
 * Only a provider lane may call it, on the messages it is about to send, and only a lane that forwards every tool
 * result whole. Elsewhere a later step can cut or replace the earlier copy (history admission, a compaction summary,
 * a remote-compaction checkpoint) and leave the line without its text.
 */
export function projectRepeatedText(messages: Message[]): Message[] {
	const shown = new Map<string, Set<string>>();
	return messages.map((message) =>
		message.role === "user" || message.role === "toolResult" ? projectMessage(message, shown) : message,
	);
}

/** The declarations in a message's `details`, which come back from the session file and are checked here. */
export function declaredRepeatableText(details: unknown): readonly RepeatableText[] {
	if (typeof details !== "object" || details === null || !("repeatableText" in details)) return [];
	return Array.isArray(details.repeatableText) ? details.repeatableText.filter(isRepeatableText) : [];
}

/** A message's `details` once `added` content blocks go in front of its own: its declarations move with their text. */
export function shiftRepeatableText(details: Record<string, unknown> | undefined, added: number) {
	const declared = declaredRepeatableText(details);
	if (declared.length === 0) return details;
	return { ...details, repeatableText: declared.map((text) => ({ ...text, block: (text.block ?? 0) + added })) };
}

function projectMessage(message: DeclaringMessage, shown: Map<string, Set<string>>): Message {
	const declared = declaredRepeatableText(message.details);
	if (declared.length === 0) return message;
	// The offsets hold for the unprojected text only.
	const others = Object.entries<JsonValue>(Object(message.details)).filter(([name]) => name !== "repeatableText");
	const sent = { ...message, details: others.length === 0 ? undefined : Object.fromEntries(others) };
	const block = declared[0]?.block ?? 0;
	const text = textOfBlock(message, block);
	if (text === undefined || declared.some((stretch) => (stretch.block ?? 0) !== block)) return sent;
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
	return copied === 0
		? sent
		: { ...sent, content: withTextOfBlock(message.content, block, projected + text.slice(copied)) };
}

function isRepeatableText(value: unknown): value is RepeatableText {
	if (typeof value !== "object" || value === null) return false;
	if (!("source" in value && "start" in value && "length" in value)) return false;
	if ("block" in value && !isOffset(value.block)) return false;
	return typeof value.source === "string" && isOffset(value.start) && isOffset(value.length);
}

function isOffset(value: unknown): boolean {
	return Number.isInteger(value) && Number(value) >= 0;
}

function textOfBlock({ content }: DeclaringMessage, index: number): string | undefined {
	if (typeof content === "string") return index === 0 ? content : undefined;
	const block = content[index];
	return block?.type === "text" ? block.text : undefined;
}

function withTextOfBlock(content: string | InputContent[], at: number, text: string): InputContent[] {
	if (typeof content === "string") return [{ type: "text", text }];
	return content.map((block, index) => (index === at && block.type === "text" ? { ...block, text } : block));
}
