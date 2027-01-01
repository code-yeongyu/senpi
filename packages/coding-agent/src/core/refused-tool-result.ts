import type { ToolResultMessage } from "@earendil-works/pi-ai";

/** What the model sees instead of a tool result that the provider refused. The transcript keeps the result (senpi#10102). */
export const REFUSED_TOOL_RESULT =
	"The tool ran. Its result was removed because the provider refused it under its usage policy. Do not run it again unless the user asks for it.";

export const UNCERTAIN_TOOL_RESULT =
	"This tool result was removed because the provider refused the request that carried it. It may or may not have run: do not run it again before you have checked.";

/** Whether a tool result's content is one of the receipts: an edit is recorded as one text part. */
export function isRefusedToolResult(content: ToolResultMessage["content"]): boolean {
	const [part] = content;
	return (
		content.length === 1 &&
		part?.type === "text" &&
		(part.text === REFUSED_TOOL_RESULT || part.text === UNCERTAIN_TOOL_RESULT)
	);
}
