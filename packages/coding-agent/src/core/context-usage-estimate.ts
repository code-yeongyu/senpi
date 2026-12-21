import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens } from "./compaction/index.ts";
import { RESIDENT_STRING_PREFIX } from "./session-resident-store.ts";

/**
 * Estimates tokens for `message` without hydrating spilled resident strings from disk (senpi#9309).
 * When a message holds resident tokens, string lengths are resolved in O(1) from `stringLength`;
 * plain messages delegate directly to `estimateTokens`.
 */
export function estimateMessageTokensWithoutHydration(
	message: AgentMessage,
	stringLength: (text: string) => number,
): number {
	if (!containsResidentToken(message)) return estimateTokens(message);
	const chars = measureChars(message, stringLength);
	return Math.ceil(chars / 4);
}

function containsResidentToken(value: unknown): boolean {
	if (typeof value === "string") return value.startsWith(RESIDENT_STRING_PREFIX);
	if (Array.isArray(value)) {
		for (const item of value) if (containsResidentToken(item)) return true;
		return false;
	}
	if (typeof value === "object" && value !== null) {
		for (const field of Object.values(value)) if (containsResidentToken(field)) return true;
	}
	return false;
}

function measureChars(message: AgentMessage, stringLength: (text: string) => number): number {
	let chars = 0;
	switch (message.role) {
		case "user":
		case "toolResult":
		case "custom":
			return measureContent(message.content, stringLength);
		case "bashExecution":
			return stringLength(message.command) + stringLength(message.output);
		case "assistant":
			for (const block of message.content) {
				if (block.type === "text") chars += stringLength(block.text);
				else if (block.type === "thinking") chars += stringLength(block.thinking);
				else if (block.type === "toolCall") {
					chars += block.name.length + measureUnknown(block.arguments, stringLength);
				}
			}
			return chars;
		default:
			return estimateTokens(message) * 4;
	}
}

function measureContent(content: unknown, stringLength: (text: string) => number): number {
	if (typeof content === "string") return stringLength(content);
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const type = Reflect.get(block, "type");
		if (type === "text") {
			const text = Reflect.get(block, "text");
			if (typeof text === "string") chars += stringLength(text);
		} else if (type === "image") {
			chars += 4800;
		}
	}
	return chars;
}

function measureUnknown(value: unknown, stringLength: (text: string) => number): number {
	if (typeof value === "string") return stringLength(value);
	if (typeof value === "number" || typeof value === "boolean") return String(value).length;
	if (Array.isArray(value)) {
		let sum = 2;
		for (const item of value) sum += measureUnknown(item, stringLength) + 1;
		return sum;
	}
	if (typeof value === "object" && value !== null) {
		let sum = 2;
		for (const [k, v] of Object.entries(value)) sum += k.length + 3 + measureUnknown(v, stringLength);
		return sum;
	}
	return 4;
}
