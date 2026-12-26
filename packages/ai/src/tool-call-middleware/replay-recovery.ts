import type { JsonObject, JsonValue, Message, Tool } from "../types.ts";
import { replayCallKey, replayCallKeys, replayHeader, replayMarker } from "../utils/replay-header.ts";
import { validateToolArguments } from "../utils/validation.ts";
import type { RecoveryStreamParser } from "./protocols/anthropic-xml/recovery-stream.ts";
import type { StreamParserEvent } from "./types.ts";

const maxLength = 64 * 1024;

function isArgumentObject(value: JsonValue): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Headers the request itself showed the model as text: a document, a tool result or a user message.
 * Repeating one is a quotation of that source, not a request to act (#8682).
 */
export function quotedReplayCalls(history: readonly Message[]): ReadonlySet<string> {
	const keys = new Set<string>();
	for (const message of history) {
		const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
		for (const block of blocks) {
			if (block?.type === "text" && typeof block.text === "string") {
				for (const key of replayCallKeys(block.text)) keys.add(key);
			}
		}
	}
	return keys;
}

/** A raw line break cannot occur inside a JSON string. Validate the entire batch before emitting any call. */
function parseBatch(
	text: string,
	tools: readonly Tool[],
	quoted: ReadonlySet<string>,
): StreamParserEvent[] | undefined {
	const events: StreamParserEvent[] = [];
	const ids = new Set<string>();
	for (const part of text.split(/\n(?=\[Tool Call: )/)) {
		const match = replayHeader.exec(part);
		if (!match || match.index !== 0) return undefined;
		const [prefix, name, sourceId] = match;
		const matches = tools.filter((tool) => tool.name === name);
		if (matches.length !== 1 || ids.has(sourceId) || quoted.has(replayCallKey(name, sourceId))) return undefined;
		const index = ids.size;
		ids.add(sourceId);
		const json = part.slice(prefix.length).trim();
		const id = "replay";
		try {
			const args: JsonValue = JSON.parse(json);
			if (!isArgumentObject(args)) return undefined;
			validateToolArguments(matches[0], { type: "toolCall", id, name, arguments: args });
			events.push(
				{ type: "toolcall_start", index, name, id },
				{ type: "toolcall_delta", index, argumentsDelta: json },
				{ type: "toolcall_end", index, name, id, arguments: args },
			);
		} catch {
			return undefined;
		}
	}
	return events;
}

/** Hold only a possible line-start suffix. Never feed its JSON through a second tool grammar. */
export function createReplayRecoveryParser(
	tools: readonly Tool[],
	quoted: ReadonlySet<string>,
	primary?: RecoveryStreamParser,
): RecoveryStreamParser {
	let lineStart = true;
	let pending = "";
	let primaryCall = false;
	let overflowed = false;

	function literal(): StreamParserEvent[] {
		const text = pending;
		pending = "";
		return text ? [{ type: "text", text }] : [];
	}

	return {
		get inArguments() {
			return pending.length >= replayMarker.length;
		},
		feed(delta) {
			if (overflowed) return [{ type: "text", text: delta }];
			if (primaryCall && primary) return primary.feed(delta);
			let visible = "";
			for (const char of delta) {
				if (overflowed) {
					visible += char;
					continue;
				}
				if (pending || (lineStart && char === "[")) {
					pending += char;
					if (pending.length > maxLength) {
						// No suffix of an oversized batch may execute on its own.
						overflowed = true;
						visible += pending;
						pending = "";
					}
					if (pending.length <= replayMarker.length && !replayMarker.startsWith(pending)) {
						visible += pending;
						pending = "";
					}
				} else {
					visible += char;
				}
				lineStart = char === "\n";
			}
			if (!visible) return [];
			if (!primary || overflowed) return [{ type: "text", text: visible }];
			const events = primary.feed(visible);
			primaryCall = events.some((event) => event.type === "toolcall_start");
			return events;
		},
		interrupt() {
			lineStart = false;
			return [...(primary?.interrupt() ?? []), ...literal()];
		},
		finish() {
			const events = primary?.finish() ?? [];
			if (!pending) return events;
			const recovered =
				!primaryCall && !events.some((event) => event.type !== "text")
					? parseBatch(pending, tools, quoted)
					: undefined;
			return [...events, ...(recovered ?? literal())];
		},
	};
}
