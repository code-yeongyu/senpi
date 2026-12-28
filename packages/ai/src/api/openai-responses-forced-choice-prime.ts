import type { ResponseCreateParamsStreaming, ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { rejectsPersistentSetting, usesPersistentReasoning } from "../openai-persistent.ts";
import { primeStreamUntilContent } from "../utils/tool-choice-fallback.ts";
import { responsesErrorEventFailure, responsesFailedEventFailure } from "./openai-responses-shared.ts";

function hasUsage(event: Extract<ResponseStreamEvent, { type: "response.failed" }>): boolean {
	const usage = event.response?.usage;
	if (!usage) return false;
	// Some gateways supply zero totals with nonzero reasoning or cache counters.
	return [
		usage.input_tokens,
		usage.output_tokens,
		usage.total_tokens,
		...Object.values(usage.input_tokens_details ?? {}),
		...Object.values(usage.output_tokens_details ?? {}),
	].some((count) => count != null && count !== 0);
}

/**
 * Model output or a terminal event. The lifecycle events a stream sends before any output and a
 * gateway's own keepalive frames (any type outside the `response.` namespace) carry neither.
 */
function responsesEventHasContent(event: ResponseStreamEvent): boolean {
	const type: string = event.type;
	switch (type) {
		case "response.created":
		case "response.queued":
		case "response.in_progress":
			return false;
		default:
			return type.startsWith("response.");
	}
}

/**
 * Reads a forced Responses request's stream up to its first content, so a refusal a keepalive gateway
 * sends in-band after answering 200 is raised while the request can still be retried without
 * `tool_choice` (senpi#8636). The SDK throws an `error` frame that carries an `error` object itself; one
 * it passes through as data is raised here as the same failure the stream parser would raise.
 */
export function primeResponsesStream(
	stream: AsyncIterable<ResponseStreamEvent>,
	siwc: boolean,
	params?: ResponseCreateParamsStreaming,
): Promise<AsyncIterable<ResponseStreamEvent>> {
	return primeStreamUntilContent(stream, (event) => {
		if (event.type === "error") throw responsesErrorEventFailure(event, siwc);
		// Only intercept a rejected admission. Leave metered failures to the normal usage recorder.
		if (event.type === "response.failed" && params && usesPersistentReasoning(params)) {
			if (event.response?.error && !event.response.output?.length && !hasUsage(event)) {
				const failure = responsesFailedEventFailure(event);
				if (rejectsPersistentSetting(params, failure)) throw failure;
			}
		}
		return responsesEventHasContent(event);
	});
}
