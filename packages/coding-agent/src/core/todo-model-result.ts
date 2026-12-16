import { createHash } from "node:crypto";
import type { ToolResultMessage } from "@earendil-works/pi-ai";

export type TodoReceipt = { sourceHash: string; text: string };

function digest(text: string): string {
	return createHash("sha256").update(text).digest("base64url");
}

export function todoReceipt(source: string, text: string): TodoReceipt {
	return { sourceHash: digest(source), text };
}

/** Only project the exact built-in result. Context edits and hook replacements take precedence. */
export function projectTodoResult(message: ToolResultMessage): ToolResultMessage {
	if (message.toolName !== "todo" || message.isError || message.content.length !== 1) return message;
	const block = message.content[0];
	const details = message.details;
	if (block.type !== "text" || !details || typeof details !== "object" || !("todoReceipt" in details)) return message;
	if (!details.op || details.op === "view") return message;
	const receipt = details.todoReceipt;
	if (!receipt || typeof receipt !== "object" || !("sourceHash" in receipt)) return message;
	if (typeof receipt.text !== "string" || receipt.sourceHash !== digest(block.text)) return message;
	return { ...message, content: [{ ...block, text: receipt.text }] };
}
