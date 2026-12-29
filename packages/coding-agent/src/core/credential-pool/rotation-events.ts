import { type AssistantMessageEvent, sanitizeProviderDiagnostic } from "@earendil-works/pi-ai";
import { attachProviderDiagnostic } from "@earendil-works/pi-ai/utils/provider-diagnostic-carrier";
import { isProviderReplaySuppressed, TURN_RETRY_SUPPRESSION_PREFIX } from "@earendil-works/pi-ai/utils/retry";

/**
 * Frames that announce the message or open a block without delivering any of
 * its content. Nothing the user can read has been committed after them, so a
 * replacement attempt may still take over the stream (default-DENY: every other
 * event type, known or unknown, counts as committed).
 */
const PRE_COMMIT_EVENT_TYPES: ReadonlySet<AssistantMessageEvent["type"]> = new Set<AssistantMessageEvent["type"]>([
	"start",
	"text_start",
	"thinking_start",
	"toolcall_start",
]);

export function isCommittedRotationOutput(event: AssistantMessageEvent): boolean {
	return !PRE_COMMIT_EVENT_TYPES.has(event.type);
}

export function isRotationStreamStart(event: AssistantMessageEvent): boolean {
	return event.type === "start";
}

/**
 * The failure a terminal error event carries, with the adapter's structured diagnostic for
 * classification: its HTTP status, and the provider's own error code, which outranks the message
 * prose (senpi#3216).
 */
export function rotationErrorFromEvent(event: AssistantMessageEvent): unknown {
	if (event.type !== "error") return undefined;
	// A terminal event can carry a complete tool call without a preceding
	// delta. Preserve that replay barrier when projecting it onto an Error.
	const raw = event.error.errorMessage ?? "provider stream error";
	const failure = new Error(
		isProviderReplaySuppressed(event.error) && !raw.startsWith(TURN_RETRY_SUPPRESSION_PREFIX)
			? TURN_RETRY_SUPPRESSION_PREFIX + raw
			: raw,
	);
	// Cancelling an SSE request can look like a missing end-of-stream event.
	// The explicit abort owns the decision, even if its text says to retry.
	if (event.reason === "aborted" || event.error.stopReason === "aborted") failure.name = "AbortError";
	attachProviderDiagnostic(failure, sanitizeProviderDiagnostic(event.error.providerDiagnostic));
	const status = event.error.providerDiagnostic?.httpStatus;
	return status === undefined ? failure : Object.assign(failure, { status });
}
