import type { AssistantMessage } from "@earendil-works/pi-ai";
import { TURN_RETRY_SUPPRESSION_PREFIX } from "../turn-retry-eligibility.ts";

export type CredentialPoolRetryOffer = { readonly remaining: number };

/**
 * The pool's mid-stream retry offer on a failed assistant message: the login that served it is
 * blocked and `remaining` other logins can still serve. Undefined when the failure may not be
 * replayed: a wrong stop reason, a local failure, a suppressed replay, a response that already
 * streamed a tool call, or no other usable login (senpi#9994).
 */
export function credentialPoolRetryOffer(message: AssistantMessage): CredentialPoolRetryOffer | undefined {
	const offer = message.credentialPoolRetry;
	if (offer === undefined || !Number.isInteger(offer.remaining) || offer.remaining < 1) return undefined;
	if (message.stopReason !== "error" || message.failureSource === "local") return undefined;
	if (message.errorMessage?.startsWith(TURN_RETRY_SUPPRESSION_PREFIX)) return undefined;
	if (message.content.some((block) => block.type === "toolCall")) return undefined;
	return offer;
}
