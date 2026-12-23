import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { RESIDENT_STRING_PREFIX } from "./session-resident-store.ts";

const LOST_IMAGE_TEXT = "[An image that was here is no longer available.]";
const LOST_TEXT = "[Text that was here is no longer available.]";

function isToken(value: unknown): boolean {
	return typeof value === "string" && value.startsWith(RESIDENT_STRING_PREFIX);
}

function withoutTokens(value: unknown): unknown {
	if (isToken(value)) return LOST_TEXT;
	if (Array.isArray(value)) {
		const items = value.map(withoutTokens);
		return items.some((item, index) => item !== value[index]) ? items : value;
	}
	if (typeof value !== "object" || value === null) return value;
	if (Reflect.get(value, "type") === "image" && isToken(Reflect.get(value, "data"))) {
		return { type: "text", text: LOST_IMAGE_TEXT };
	}
	const fields = Object.entries(value).map(([key, field]) => [key, withoutTokens(field)] as const);
	return fields.some(([key, field]) => field !== Reflect.get(value, key))
		? { ...value, ...Object.fromEntries(fields) }
		: value;
}

/**
 * Copies of the messages that still hold a resident token, with a note in its place; the others are returned as they
 * are. Only for the request that is sent: the session keeps its tokens, so a string that comes back is used again.
 */
export function withoutResidentTokens(messages: readonly AgentMessage[]): AgentMessage[] {
	return messages.map((message) => withoutTokens(message) as AgentMessage);
}
