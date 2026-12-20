import { isQuotaExhaustionMessage } from "@earendil-works/pi-ai";
import { isBillingErrorMessage } from "./billing.ts";
import { fallbackClassificationText } from "./classification-text.ts";

export const SESSION_RETRY_REASONS = ["rate_limit", "overloaded", "server_error"] as const;
export type SessionRetryReason = (typeof SESSION_RETRY_REASONS)[number];

/** Restrict a switch the retry planner already proposed. Never turn a refusal into a retry. */
export function permitsSessionFallback(reasons: readonly SessionRetryReason[], message: string | undefined): boolean {
	if (!message || isBillingErrorMessage(message) || isQuotaExhaustionMessage(message)) return false;
	const text = fallbackClassificationText(message);
	if (!text) return false;
	if (/\b(?:40[123]|insufficient_quota|invalid_api_key|authentication_error|content_filter)\b/i.test(text))
		return false;
	return (
		(reasons.includes("rate_limit") && /\b(?:429|rate[ _-]?limit(?:ed|_error)?)\b/i.test(text)) ||
		(reasons.includes("overloaded") && /\boverloaded(?:_error)?\b/i.test(text)) ||
		(reasons.includes("server_error") && /^(?:http(?: error)?[ :]+)?5\d\d\b/i.test(text))
	);
}
