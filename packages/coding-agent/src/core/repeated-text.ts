import type { InputContent, JsonValue, Message } from "@earendil-works/pi-ai";

/**
 * A stretch of a message's text that another message may carry as well. A tool result or custom message lists its
 * stretches under `details.repeatableText`, in ascending order within each content block.
 */
export interface RepeatableText {
	/** Names what the text came from, in words the model can match to the message that shows it: "eval cell abc". */
	readonly source: string;
	/** Index of the content block that holds the text; the first one when absent. */
	readonly block?: number;
	readonly start: number;
	readonly length: number;
}

type DeclaringMessage = Extract<Message, { role: "user" | "toolResult" }>;

/**
 * Send a declared text once per request: a later copy becomes a line naming what showed it. Only an identical text of
 * an earlier message in `messages` counts, so a request that lost the earlier message carries the later copy in full.
 *
 * Only a provider lane may call it, on the messages it is about to send, and only a lane that forwards every tool
 * result whole. Elsewhere a later step can cut or replace the earlier copy (history admission, a compaction summary,
 * a remote-compaction checkpoint) and leave the line without its text.
 */
export function projectRepeatedText(messages: Message[]): Message[] {
	const shown = new Map<string, string>();
	return messages.map((message) =>
		message.role === "user" || message.role === "toolResult" ? projectMessage(message, shown) : message,
	);
}

/** The declarations in a message's `details`, which come back from the session file and are checked here. */
export function declaredRepeatableText(details: unknown): readonly RepeatableText[] {
	if (typeof details !== "object" || details === null || !("repeatableText" in details)) return [];
	return Array.isArray(details.repeatableText) ? details.repeatableText.filter(isRepeatableText) : [];
}

/** Declares the text under each heading of a block, up to the next heading, without the white space around it. */
export function repeatableSections(
	text: string,
	block: number,
	sections: readonly { readonly heading: string; readonly source: string }[],
): RepeatableText[] {
	const found = sections.flatMap(({ heading, source }) => {
		const at = text.indexOf(heading);
		return at < 0 ? [] : [{ source, at, bodyStart: at + heading.length }];
	});
	found.sort((a, b) => a.at - b.at);
	return found.flatMap(({ source, bodyStart }, index) => {
		const body = text.slice(bodyStart, found[index + 1]?.at);
		const start = bodyStart + body.length - body.trimStart().length;
		const length = body.trim().length;
		return length === 0 ? [] : [{ source, block, start, length }];
	});
}

/** `details` of a tool result with more declared stretches; `undefined` when they have no place in it. */
export function detailsWithRepeatableText(
	details: unknown,
	added: readonly RepeatableText[],
): Record<string, unknown> | undefined {
	if (details === undefined || details === null) return { repeatableText: added };
	if (typeof details !== "object" || Array.isArray(details)) return undefined;
	return { ...details, repeatableText: [...declaredRepeatableText(details), ...added] };
}

/** `shown` maps each text the request already carries to the source it was shown for. */
function projectMessage(message: DeclaringMessage, shown: Map<string, string>): Message {
	const declared = declaredRepeatableText(message.details);
	if (declared.length === 0) return message;
	const projected = new Map<number, { text: string; copied: number }>();
	for (const { source, block = 0, start, length } of declared) {
		const text = blockText(message, block);
		const { text: before, copied } = projected.get(block) ?? { text: "", copied: 0 };
		if (text === undefined || start < copied || start + length > text.length) continue;
		const stretch = text.slice(start, start + length);
		const earlier = shown.get(stretch);
		if (earlier === undefined) {
			shown.set(stretch, source);
			continue;
		}
		const pointer = `[Same text as shown above for ${earlier}; not repeated.]`;
		if (pointer.length >= length) continue;
		projected.set(block, { text: before + text.slice(copied, start) + pointer, copied: start + length });
	}
	// The offsets hold for the unprojected text only.
	const others = Object.entries<JsonValue>(Object(message.details)).filter(([name]) => name !== "repeatableText");
	const sent = { ...message, details: others.length === 0 ? undefined : Object.fromEntries(others) };
	if (projected.size === 0) return sent;
	const content: InputContent[] =
		typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
	return {
		...sent,
		content: content.map((block, index) => {
			const change = projected.get(index);
			if (change === undefined || block.type !== "text") return block;
			return { ...block, text: change.text + block.text.slice(change.copied) };
		}),
	};
}

function isRepeatableText(value: unknown): value is RepeatableText {
	if (typeof value !== "object" || value === null) return false;
	if (!("source" in value && "start" in value && "length" in value)) return false;
	const block = "block" in value ? value.block : 0;
	return typeof value.source === "string" && [value.start, value.length, block].every(isOffset);
}

function isOffset(value: unknown): boolean {
	return Number.isInteger(value) && Number(value) >= 0;
}

function blockText({ content }: DeclaringMessage, block: number): string | undefined {
	if (typeof content === "string") return block === 0 ? content : undefined;
	const part = content[block];
	return part?.type === "text" ? part.text : undefined;
}
