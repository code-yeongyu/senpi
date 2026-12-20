import type { AssistantMessage } from "../types.ts";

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
	// Claude SDK errors and the session's rendered policy failure (senpi#9078).
	/\bClaude refused this request\b/i,
	/\breasoning_extraction\b/i,
	/\bblocked\b[^\n]*\bTerms of Service restrictions\b/i,
	/\bdeclined this request under its provider['’]s usage policy\b/i,
	// Provider error envelopes sometimes survive only as a serialized HTTP body.
	/"stop_reason"\s*:\s*"refusal"/i,
	/"(?:type|code)"\s*:\s*"(?:refusal|policy_refusal|content_policy_violation|content_filter)"/i,
];

/**
 * Returns true when an assistant response is a provider policy refusal: the model declined the
 * content, so repeating the same request on that model cannot help. Only provider stop/error fields are read, never
 * message content or tool output: typed stop details decide first; the wording is matched only in the error text of
 * a provider error, so a reply or tool result that quotes it is never a refusal.
 */
export function isClassifierRefusal(message: AssistantMessage): boolean {
	if (message.failureSource === "local" || (message.stopReason !== "error" && message.stopReason !== "toolUse"))
		return false;
	if (message.stopDetails?.type === "refusal" || message.stopDetails?.type === "sensitive") return true;
	if (message.stopReason !== "error") return false;
	if (message.rawStopReason === "refusal" || message.rawStopReason === "content_filter") return true;
	const code = message.providerDiagnostic?.code;
	if (code && /^(?:refusal|policy_refusal|reasoning_extraction|content_policy_violation|content_filter)$/i.test(code))
		return true;
	const text = message.errorMessage;
	if (!text) return false;
	return POLICY_REFUSAL_PATTERNS.some((pattern) => pattern.test(text));
}
