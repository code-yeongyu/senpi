import { createHash } from "node:crypto";
import type { ToolResultMessage } from "@earendil-works/pi-ai";

export type TodoReceipt = { sourceHash: string; sourceLength?: number; text: string };

function digest(text: string): string {
	return createHash("sha256").update(text).digest("base64url");
}

export function todoReceipt(source: string, text: string): TodoReceipt {
	return { sourceHash: digest(source), sourceLength: source.length, text };
}

/**
 * Project the built-in result to its compact receipt. A hook replacement takes precedence;
 * a hook suffix appended verbatim after the built-in result (such as a `<system-reminder>`)
 * is preserved after the receipt.
 */
export function projectTodoResult(message: ToolResultMessage): ToolResultMessage {
	if (message.toolName !== "todo" || message.isError || message.content.length === 0) return message;
	const [block, ...rest] = message.content;
	const details = message.details;
	if (block.type !== "text" || !details || typeof details !== "object" || !("todoReceipt" in details)) return message;
	if (!details.op || details.op === "view") return message;
	const receipt = details.todoReceipt;
	if (!receipt || typeof receipt !== "object" || !("sourceHash" in receipt)) return message;
	if (typeof receipt.text !== "string") return message;
	if (receipt.sourceHash === digest(block.text)) {
		return { ...message, content: [{ ...block, text: receipt.text }, ...rest] };
	}
	if (
		typeof receipt.sourceLength === "number" &&
		block.text.length > receipt.sourceLength &&
		receipt.sourceHash === digest(block.text.slice(0, receipt.sourceLength))
	) {
		return {
			...message,
			content: [{ ...block, text: receipt.text + block.text.slice(receipt.sourceLength) }, ...rest],
		};
	}
	return message;
}
