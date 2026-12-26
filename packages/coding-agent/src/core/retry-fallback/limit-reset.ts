import type { AssistantMessage } from "@earendil-works/pi-ai";
import { stripProviderRequestIds } from "@earendil-works/pi-ai/utils/retry";
import { extract429RetryAfterMs, parseRetryAfterMsMarker } from "@earendil-works/pi-ai/utils/retry-hint";
import { usageLimitResetMs } from "../credential-pool/reset-time.ts";
import { fallbackClassificationText } from "./classification-text.ts";
import { usageLimitScope } from "./usage-limit.ts";

const RATE_LIMIT_PATTERN = /\b429\b|rate[- _]?limit|too many requests/i;
/** The time an answer takes, or clocks that differ. */
const JUST_PASSED_MS = 5 * 60_000;

/**
 * The wall-clock moment (epoch ms) a failed request's limit lifts, when the failure names one:
 * the adapter's structured quota/rate-limit reset first, then usage-limit reset prose or fields,
 * then a Retry-After hint. Undefined when the failure names no future reset.
 */
export function limitResetAt(
	message: Pick<AssistantMessage, "errorMessage" | "providerDiagnostic">,
	wallNow: number,
): number | undefined {
	const diagnostic = message.providerDiagnostic;
	const resetsAt = diagnostic?.resetsAt;
	if (
		(diagnostic?.category === "quota" || diagnostic?.category === "rate_limit") &&
		resetsAt !== undefined &&
		Number.isFinite(resetsAt) &&
		resetsAt > wallNow
	) {
		return resetsAt;
	}
	const text = fallbackClassificationText(message.errorMessage) ?? "";
	const resetMs =
		usageLimitResetMs(text, wallNow) ?? parseRetryAfterMsMarker(text) ?? extract429RetryAfterMs({ bodyText: text });
	return resetMs !== undefined && Number.isFinite(resetMs) && resetMs > 0 ? wallNow + resetMs : undefined;
}

/**
 * The reset still ahead that a usage or rate limit stated. Undefined for any other failure, for a limit that stated none
 * and for one whose reset has passed.
 */
export function statedLimitReset(
	message: Pick<AssistantMessage, "errorMessage" | "errorCause" | "providerDiagnostic">,
	wallNow: number,
): number | undefined {
	const category = message.providerDiagnostic?.category;
	const isLimit =
		category === "quota" ||
		category === "rate_limit" ||
		usageLimitScope(message) !== undefined ||
		RATE_LIMIT_PATTERN.test(stripProviderRequestIds(fallbackClassificationText(message.errorMessage) ?? ""));
	const resetAt = isLimit ? limitResetAt(message, wallNow) : undefined;
	if (resetAt === undefined) return undefined;
	// "resets 3pm" read a moment late names tomorrow's 3pm. Read from a little earlier, it names the one that passed; a
	// duration only moves along.
	const earlier = limitResetAt(message, wallNow - JUST_PASSED_MS);
	const passed = earlier !== undefined && earlier <= wallNow && earlier + JUST_PASSED_MS !== resetAt;
	return passed ? undefined : resetAt;
}
