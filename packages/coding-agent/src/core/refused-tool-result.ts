import type { TextContent, ToolResultMessage } from "@earendil-works/pi-ai";

/** What the model sees instead of a tool result that the provider refused. The transcript keeps the result (senpi#10102). */
export const REFUSED_TOOL_RESULT =
	"The tool ran. Its result was removed because the provider refused it under its usage policy. Do not run it again unless the user asks for it.";

export const UNCERTAIN_TOOL_RESULT =
	"This tool result was removed because the provider refused the request that carried it. It may or may not have run: do not run it again before you have checked.";

export const REFUSED_DELIVERY = "Delivery withheld under the provider's policy. ";

export function isRefusedReceipt(content: unknown): content is string | TextContent[] {
	return typeof content === "string"
		? content.startsWith(REFUSED_DELIVERY)
		: Array.isArray(content) && isRefusedToolResult(content);
}

/** Whether a tool result's content is one of the receipts: an edit is recorded as one text part. */
export function isRefusedToolResult(content: readonly { type: string; text?: string }[]): boolean {
	const text = content.length === 1 ? content[0].text : undefined;
	return text === REFUSED_TOOL_RESULT || text === UNCERTAIN_TOOL_RESULT;
}

/** Only the receipt can travel with this result. The original details can include
 * typed answers, paths from nested calls and the names of tools loaded by the call. */
export function toolReceipt(message: ToolResultMessage, content: ToolResultMessage["content"]): ToolResultMessage {
	const { details: _details, nestedCalls: _calls, addedToolNames: _names, ...result } = message;
	return { ...result, content };
}
