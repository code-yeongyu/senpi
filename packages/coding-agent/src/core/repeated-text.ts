import { getContextProvenance, type InputContent, type JsonValue, type Message } from "@earendil-works/pi-ai";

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

type DeclaringMessage = Extract<Message, { role: "user" | "toolResult" }>;

/**
 * Send a declared text once per request: a later copy becomes a line naming its source. Only an identical text of an
 * earlier message in `messages` counts, so a request that lost the earlier message carries the later copy in full.
 *
 * Call it on the messages as they are sent. A step that shortens or drops messages afterwards (history admission,
 * a compaction summary) could cut the earlier copy and leave the line without its text.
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

function projectMessage(message: DeclaringMessage, shown: Map<string, Set<string>>): Message {
	const declared = declaredRepeatableText(message.details);
	// A message with provenance belongs to a remote-compaction checkpoint. The payload rewrite replaces it with the
	// checkpoint, and only while it is unchanged, so it neither shows a text nor may lose one.
	if (declared.length === 0 || getContextProvenance(message) !== undefined) return message;
	// The offsets hold for the unprojected text only.
	const others = Object.entries<JsonValue>(Object(message.details)).filter(([name]) => name !== "repeatableText");
	const sent = { ...message, details: others.length === 0 ? undefined : Object.fromEntries(others) };
	const text = firstText(message);
	if (text === undefined) return sent;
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
	return copied === 0 ? sent : { ...sent, content: withFirstText(message.content, projected + text.slice(copied)) };
}

function isRepeatableText(value: unknown): value is RepeatableText {
	if (typeof value !== "object" || value === null) return false;
	if (!("source" in value && "start" in value && "length" in value)) return false;
	return typeof value.source === "string" && isOffset(value.start) && isOffset(value.length);
}

function isOffset(value: unknown): boolean {
	return Number.isInteger(value) && Number(value) >= 0;
}

function firstText({ content }: DeclaringMessage): string | undefined {
	if (typeof content === "string") return content;
	return content[0]?.type === "text" ? content[0].text : undefined;
}

function withFirstText(content: string | InputContent[], text: string): InputContent[] {
	if (typeof content === "string") return [{ type: "text", text }];
	return content.map((block, index) => (index === 0 && block.type === "text" ? { ...block, text } : block));
}
