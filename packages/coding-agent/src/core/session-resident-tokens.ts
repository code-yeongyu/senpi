import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { RESIDENT_STRING_PREFIX, type ResidentStringStore } from "./session-resident-store.ts";

const LOST_IMAGE_TEXT = "[An image that was here is no longer available.]";
const LOST_TEXT = "[Text that was here is no longer available.]";

function isLost(part: object, key: string): boolean {
	const value: unknown = Reflect.get(part, key);
	return typeof value === "string" && value.startsWith(RESIDENT_STRING_PREFIX);
}

function without(part: object, key: string): object {
	const rest = { ...part };
	Reflect.deleteProperty(rest, key);
	return rest;
}

/**
 * A content part whose own string is lost, in a form a provider accepts. A signature proves the exact text a provider
 * wrote, so it is left out, never replaced; a redacted thinking part is nothing but its signature, so it goes whole.
 */
function readablePart(part: unknown): unknown[] {
	if (typeof part !== "object" || part === null) return [part];
	switch (Reflect.get(part, "type")) {
		case "image":
			return [isLost(part, "data") ? { type: "text", text: LOST_IMAGE_TEXT } : part];
		case "text":
			return [isLost(part, "textSignature") ? without(part, "textSignature") : part];
		case "thinking":
			if (!isLost(part, "thinkingSignature")) return [part];
			return Reflect.get(part, "redacted") === true ? [] : [without(part, "thinkingSignature")];
		default:
			return [part];
	}
}

/**
 * Copies of the messages that still hold a resident token, with a note in its place; the others are returned as they
 * are. Only for the request that is sent: the session keeps its tokens, so a string that comes back is used again.
 */
export function withoutResidentTokens(
	messages: readonly AgentMessage[],
	store: Pick<ResidentStringStore, "replaceTokens">,
): AgentMessage[] {
	return messages.map((message) => {
		const content: unknown = Reflect.get(message, "content");
		if (!Array.isArray(content)) return store.replaceTokens(message, LOST_TEXT);
		const parts = content.flatMap(readablePart);
		const isChanged = parts.length !== content.length || parts.some((part, index) => part !== content[index]);
		return store.replaceTokens(isChanged ? ({ ...message, content: parts } as AgentMessage) : message, LOST_TEXT);
	});
}
