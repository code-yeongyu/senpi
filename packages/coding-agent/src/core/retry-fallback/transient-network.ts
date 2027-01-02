import { providerTransportReason, stripProviderRequestIds } from "@earendil-works/pi-ai/utils/retry";
import { fallbackClassificationText } from "./classification-text.ts";

// A limit, spent account, loaded model or server-side failure (5xx, "unavailable") is the provider's
// answer, even beside a timeout, matching the precedence in cooldown.ts.
const PROVIDER_VERDICT =
	/usage[- ]limit|quota|billing|credits|rate[ -]?limit|\b429\b|too many requests|overloaded|capacity|forbidden|resets? (?:at|in)\b|\b5\d\d\b|server|unavailable|high demand|overflow/;

function normalize(errorMessage: string): string {
	return stripProviderRequestIds(errorMessage).toLowerCase();
}

export function isTransportFailureText(normalizedMessage: string): boolean {
	// A TLS or watchdog diagnostic can shorten a cooldown without granting permission to replay.
	return (
		providerTransportReason(normalizedMessage) !== undefined ||
		/\btls\b|\bssl\b|timed? out|timeout|terminated|ended without/.test(normalizedMessage)
	);
}

export function isPureNetworkTransient(errorMessage: string | undefined): boolean {
	const text = fallbackClassificationText(errorMessage);
	if (text === undefined) return false;
	const message = normalize(text);
	return isTransportFailureText(message) && !PROVIDER_VERDICT.test(message);
}
