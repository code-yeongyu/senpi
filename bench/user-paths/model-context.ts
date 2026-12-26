import type { ModelRequest } from "./path.ts";

/**
 * What the model was asked to read for one action, counted from the request the fake server received:
 * the request's bytes, its message count and the text characters across its messages.
 */
export function modelContextMetrics(request: ModelRequest): Readonly<Record<string, readonly number[]>> {
	let chars = 0;
	for (const message of request.messages) chars += message.text.length;
	return {
		modelRequestBytes: [request.bytes],
		modelContextMessages: [request.messages.length],
		modelContextChars: [chars],
	};
}
