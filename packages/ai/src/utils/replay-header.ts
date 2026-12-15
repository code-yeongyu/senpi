import { createRecoveryCodeMask } from "../tool-call-middleware/recovery-code-mask.ts";
import type { AssistantMessage, TextContent } from "../types.ts";

// Old unsigned-history rendering (#8575). Only the output parser may promote a call.
export const replayMarker = "[Tool Call: ";
export const replayHeader = /^\[Tool Call: ([\w.-]+) \(id: ([^\s()[\]]+)\)\]\r?\nArguments:[ \t]*/m;

/** Keep the input for context, but do not present a saved text-only turn as an executed action. */
export function describeReplayText(text: string): string {
	if (!text.includes(replayMarker)) return text;
	const mask = createRecoveryCodeMask();
	const headers = new RegExp(replayHeader.source, "gm");
	return [...mask.feed(text), ...mask.finish()]
		.map((part) => (part.scan ? part.text.replace(headers, "The $1 call did not run. Proposed input: ") : part.text))
		.join("");
}

// Transient history can contain incomplete blocks even when the saved transcript is valid.
function isTextBlock(block: AssistantMessage["content"][number] | null | undefined): block is TextContent {
	return block?.type === "text" && typeof block.text === "string";
}

export function describeReplayHistory(message: AssistantMessage): AssistantMessage {
	if (!message.content.some((block) => isTextBlock(block) && block.text.includes(replayMarker))) return message;
	return {
		...message,
		content: message.content.map((block) => {
			if (!isTextBlock(block)) return block;
			const text = describeReplayText(block.text);
			// A signature describes the original bytes, not the rewritten note.
			return text === block.text ? block : { type: "text", text };
		}),
	};
}
