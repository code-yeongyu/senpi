import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { messageFact } from "../message-facts.ts";
// Through the barrel, like every caller before the move: tests inject the estimator at `compaction/index.ts`.
import { estimateTokens } from "./index.ts";

/**
 * CJK text tokenizes far denser than the chars/4 prose heuristic (roughly one
 * token per 1.5 Korean characters, not four). The shared estimator undercounts
 * such text by ~2.7x, so a Korean-heavy session whose estimate "fits" could
 * still produce a summarization request over provider size limits (observed
 * 2026-08-16 as gateway HTTP 413 rejections on every fallback model). Weight
 * CJK runs so request sizing stays conservative for them, mirroring the
 * estimator's existing base64-run weighting.
 */
const CJK_CHAR_WEIGHT = 3;

export function cjkExtraChars(text: string): number {
	const len = text.length;
	let units = 0;
	for (let i = 0; i < len; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x1100) continue;
		if (
			(code >= 0x1100 && code <= 0x11ff) ||
			(code >= 0x2e80 && code <= 0x9fff) ||
			(code >= 0xac00 && code <= 0xd7af) ||
			(code >= 0xf900 && code <= 0xfaff) ||
			(code >= 0xff00 && code <= 0xffef)
		) {
			units++;
		} else if (code >= 0xd840 && code <= 0xd87e && i + 1 < len) {
			const low = text.charCodeAt(i + 1);
			if (low >= 0xdc00 && low <= 0xdfff) {
				const cp = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
				if (cp >= 0x20000 && cp <= 0x2fa1f) {
					units += 2;
					i++;
				}
			}
		}
	}
	return units * (CJK_CHAR_WEIGHT - 1);
}

/** {@link cjkExtraChars} over every string and object key `JSON.stringify(value)` would carry. */
function cjkExtraCharsIn(value: unknown, seen: Set<object> = new Set()): number {
	if (typeof value === "string") return cjkExtraChars(value);
	if (typeof value !== "object" || value === null) return 0;
	if (seen.has(value)) return 0;
	seen.add(value);
	let extra = 0;
	if (Array.isArray(value)) {
		for (const item of value) extra += cjkExtraCharsIn(item, seen);
	} else {
		for (const [key, field] of Object.entries(value)) {
			if (field !== undefined) extra += cjkExtraChars(key) + cjkExtraCharsIn(field, seen);
		}
	}
	seen.delete(value);
	return extra;
}

/** An image block costs a constant and its base64 holds no CJK, so its payload is never read. */
function cjkExtraCharsInContent(content: AgentMessageContent): number {
	if (typeof content === "string") return cjkExtraChars(content);
	let extra = 0;
	for (const block of content) if (block.type !== "image") extra += cjkExtraCharsIn(block);
	return extra;
}

type AgentMessageContent = Extract<AgentMessage, { content: unknown }>["content"];

/** The CJK correction of everything a provider sees of `message`; local `details` stay out (senpi#9012). */
function cjkExtraCharsOfMessage(message: AgentMessage): number {
	switch (message.role) {
		case "system":
			return (
				cjkExtraCharsInContent(message.content) +
				cjkExtraCharsIn(message.sections) +
				cjkExtraCharsIn(message.toolsAdded)
			);
		case "user":
		case "assistant":
			return cjkExtraCharsInContent(message.content);
		case "toolResult":
			return cjkExtraCharsIn(message.toolName) + cjkExtraCharsInContent(message.content);
		case "custom":
			return cjkExtraCharsIn(message.customType) + cjkExtraCharsInContent(message.content);
		case "bashExecution":
			return cjkExtraCharsIn(message.command) + cjkExtraCharsIn(message.output);
		case "branchSummary":
		case "compactionSummary":
			return cjkExtraCharsIn(message.summary);
		case "configurationUpdate":
			return 0;
		default:
			return cjkExtraCharsIn(message);
	}
}

/**
 * Request-sizing estimate of one message: the shared chars/4 estimate plus the CJK correction, counted wherever CJK
 * appears (text, tool arguments, outputs, summaries). A fact about the message, so a request prices only messages it
 * has not seen (senpi#9703).
 */
export const estimateWireTokens = messageFact(
	(message: AgentMessage): number => estimateTokens(message) + Math.ceil(cjkExtraCharsOfMessage(message) / 4),
);
