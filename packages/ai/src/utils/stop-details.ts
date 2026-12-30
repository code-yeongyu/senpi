import type { AssistantMessage, AssistantStopDetails } from "../types.ts";

/**
 * Provider wording for a content-policy block that arrives without typed stop details: Anthropic's
 * Usage-Policy sentence, the safeguards notice Claude Code reports as an API-error frame
 * ("<model>'s safeguards flagged this message", "Cyber safeguards flagged this session"), and
 * OpenAI's cyber flag (senpi#3898).
 */
const POLICY_REFUSAL_PATTERNS: readonly RegExp[] = [
	/This request triggered restrictions on [\s\S]+? and was blocked under Anthropic's Usage Policy\b/i,
	/\bsafeguards flagged this (?:message|session)\b/i,
	/\bflagged for possible cybersecurity risk\b/i,
];

/**
 * What providers report as the stop reason when their policy blocked the content: OpenAI-compatible completions,
 * Responses, Gemini, and Bedrock. Reasons that say something else went wrong (a malformed call, recitation) are not here.
 */
const POLICY_STOP_REASONS: ReadonlySet<string> = new Set([
	"content_filter",
	"incomplete.content_filter",
	"SAFETY",
	"PROHIBITED_CONTENT",
	"BLOCKLIST",
	"SPII",
	"guardrail_intervened",
	"content_filtered",
]);

/** Typed details for a stop the provider's policy caused, from the reason as the provider reported it (senpi#9570). */
export function policyStopDetails(rawStopReason: string | undefined): AssistantStopDetails | undefined {
	return rawStopReason !== undefined && POLICY_STOP_REASONS.has(rawStopReason) ? { type: "refusal" } : undefined;
}

/**
 * Returns true when an assistant response is a provider policy refusal: the model declined the
 * content, which no retry or other model recovers (senpi#7989). Only provider stop/error fields are read, never
 * message content or tool output: typed stop details decide first; the wording is matched only in the error text of
 * a provider error, so a reply or tool result that quotes it is never a refusal.
 */
export function isClassifierRefusal(message: AssistantMessage): boolean {
	if (message.stopReason !== "error" && message.stopReason !== "toolUse") return false;
	if (message.stopDetails?.type === "refusal" || message.stopDetails?.type === "sensitive") return true;
	// Recorded before its route marked it.
	if (message.stopReason === "error" && policyStopDetails(message.rawStopReason)) return true;
	const text = message.errorMessage;
	if (!text || message.stopReason !== "error" || message.failureSource === "local") return false;
	return POLICY_REFUSAL_PATTERNS.some((pattern) => pattern.test(text));
}
