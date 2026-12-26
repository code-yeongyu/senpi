import type { AssistantMessage } from "@earendil-works/pi-ai";
import { stripProviderRequestIds } from "@earendil-works/pi-ai/utils/retry";
import { extract429RetryAfterMs, parseRetryAfterMsMarker } from "@earendil-works/pi-ai/utils/retry-hint";
import { usageLimitResetMs } from "../credential-pool/reset-time.ts";
import { fallbackClassificationText } from "./classification-text.ts";
import { usageLimitScope } from "./usage-limit.ts";

const RATE_LIMIT_PATTERN = /\b429\b|rate[- _]?limit|too many requests/i;

/** How far behind the clock a stated reset still reads as just passed: the time an answer takes, or clocks that differ. */
const JUST_PASSED_MS = 5 * 60_000;

type LimitFailure = Pick<AssistantMessage, "errorMessage" | "providerDiagnostic">;

function structuredReset({ providerDiagnostic: diagnostic }: LimitFailure): number | undefined {
	if (diagnostic?.category !== "quota" && diagnostic?.category !== "rate_limit") return undefined;
	return Number.isFinite(diagnostic.resetsAt) ? diagnostic.resetsAt : undefined;
}

/**
 * The wall-clock moment (epoch ms) a failed request's limit lifts, when the failure names one:
 * the adapter's structured quota/rate-limit reset first, then usage-limit reset prose or fields,
 * then a Retry-After hint. Undefined when the failure names no future reset.
 */
export function limitResetAt(message: LimitFailure, wallNow: number): number | undefined {
	const resetsAt = structuredReset(message);
	if (resetsAt !== undefined && resetsAt > wallNow) return resetsAt;
	const text = fallbackClassificationText(message.errorMessage) ?? "";
	const resetMs =
		usageLimitResetMs(text, wallNow) ?? parseRetryAfterMsMarker(text) ?? extract429RetryAfterMs({ bodyText: text });
	return resetMs !== undefined && Number.isFinite(resetMs) && resetMs > 0 ? wallNow + resetMs : undefined;
}

/** The reset a failure named, when the clock passed it a moment ago. A clock time ("3pm") would read as tomorrow's. */
function justPassedReset(message: LimitFailure, wallNow: number): number | undefined {
	const since = wallNow - JUST_PASSED_MS;
	const structured = structuredReset(message);
	if (structured !== undefined && structured > since) return structured <= wallNow ? structured : undefined;
	const text = fallbackClassificationText(message.errorMessage) ?? "";
	const resetMs = usageLimitResetMs(text, since);
	// A duration reads the same from any moment; only a named moment can have passed.
	if (!resetMs || resetMs === usageLimitResetMs(text, wallNow)) return undefined;
	const resetAt = since + resetMs;
	return resetAt <= wallNow ? resetAt : undefined;
}

/**
 * Until when a failed request's limit holds the model: the reset it named, `Infinity` for a limit that named none, and
 * undefined when the failure is no limit (a dropped connection, an overload, a server error). A reset long past tells
 * nothing about a limit that still refuses, so it counts as none.
 */
export function limitedUntil(
	message: LimitFailure & Pick<AssistantMessage, "errorCause">,
	wallNow: number,
): number | undefined {
	const resetAt = justPassedReset(message, wallNow) ?? limitResetAt(message, wallNow);
	if (resetAt !== undefined) return resetAt;
	const category = message.providerDiagnostic?.category;
	const isLimit =
		category === "quota" ||
		category === "rate_limit" ||
		usageLimitScope(message) !== undefined ||
		RATE_LIMIT_PATTERN.test(stripProviderRequestIds(fallbackClassificationText(message.errorMessage) ?? ""));
	return isLimit ? Number.POSITIVE_INFINITY : undefined;
}

/** The limit known after another failure: one that names no reset, or one already past, keeps a reset still ahead. */
export function limitAfterFailure(
	known: number | undefined,
	failed: number | undefined,
	wallNow: number,
): number | undefined {
	if (failed === undefined) return known;
	const namesNoneAhead = failed === Number.POSITIVE_INFINITY || failed <= wallNow;
	const knownAhead = known !== undefined && known !== Number.POSITIVE_INFINITY && known > wallNow;
	return namesNoneAhead && knownAhead ? known : failed;
}
