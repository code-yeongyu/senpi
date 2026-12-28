import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { primeStreamUntilContent } from "../utils/tool-choice-fallback.ts";
import { responsesErrorEventFailure } from "./openai-responses-shared.ts";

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
): Promise<AsyncIterable<ResponseStreamEvent>> {
	return primeStreamUntilContent(stream, (event) => {
		if (event.type === "error") throw responsesErrorEventFailure(event, siwc);
		return responsesEventHasContent(event);
	});
}
