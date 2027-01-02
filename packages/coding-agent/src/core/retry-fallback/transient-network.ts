import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isTlsChainVerificationCode } from "@earendil-works/pi-ai";
import {
	isProviderStreamStallError,
	providerTransportReason,
	stripProviderRequestIds,
} from "@earendil-works/pi-ai/utils/retry";
import { fallbackClassificationText } from "./classification-text.ts";

// A limit, spent account, loaded model or server-side failure (5xx, "unavailable") is the provider's
// answer, even beside a timeout, matching the precedence in cooldown.ts.
const PROVIDER_VERDICT =
	/usage[-_ ]limit|quota|billing|credits|rate[-_ ]?limit|\b(?:40[0-4]|408|429|5\d\d|5xx)\b|too many requests|overloaded|capacity|forbidden|unauthorized|authentication|sign.in|model[ _]+(?:not found|not supported)|internal[ _]error|resets? (?:at|in)\b|server[ _-]error|(?:service|provider|model) (?:is )?(?:temporarily )?unavailable|temporarily.?busy|high demand|reset reason: overflow/;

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

export function isPureNetworkTransient(errorMessage: string | undefined, structuredTransport = false): boolean {
	const text = fallbackClassificationText(errorMessage);
	if (text === undefined) return structuredTransport;
	const message = normalize(text);
	return (
		!PROVIDER_VERDICT.test(message) &&
		!/(?:certificate|x509|self.signed|err_tls_cert)/.test(message) &&
		!isProviderStreamStallError({ stopReason: "error", errorMessage: message }) &&
		(structuredTransport ||
			providerTransportReason(message) !== undefined ||
			/^(?:error: )?(?:timeout|timed out)[.!]?$|\btls handshake (?:failed|error|timed out)\b/.test(message))
	);
}

export function isTransportOnlyFailure(
	failure: Pick<AssistantMessage, "errorCause" | "errorMessage" | "providerDiagnostic">,
): boolean {
	const diagnostic = failure.providerDiagnostic;
	if (failure.errorCause || diagnostic?.httpStatus !== undefined) return false;
	if (diagnostic?.code && isTlsChainVerificationCode(diagnostic.code)) return false;
	return (
		(diagnostic === undefined || diagnostic.category === "unknown" || diagnostic.category === "network") &&
		isPureNetworkTransient(failure.errorMessage, diagnostic?.category === "network")
	);
}
