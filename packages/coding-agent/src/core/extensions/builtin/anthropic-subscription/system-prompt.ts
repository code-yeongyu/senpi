import { readFileSync } from "node:fs";
import { overrideSystemPromptGuidance } from "./guidance.ts";
import { HOST_TOOL_STOP_REASON, TOOL_EXECUTION_DENIED_MESSAGE } from "./tools.ts";

/** Explains the two texts every denied tool call leaves in the conversation; see TOOL_EXECUTION_DENIED_MESSAGE. */
export const HOST_TOOL_HANDOFF_NOTE =
	"Senpi runs your tool calls on the host, outside Claude Code. Each call therefore first gets the placeholder result " +
	`"PreToolUse:<tool> hook error: ${TOOL_EXECUTION_DENIED_MESSAGE}" and the note "hook stopped continuation: ${HOST_TOOL_STOP_REASON}". ` +
	"Both are expected and mean that the call was accepted, not that it failed. " +
	'Its real result, success or failure, arrives in the next user message under "Tool result (<tool>, id=<call id>)".';

// Measured CLI behavior joins system-prompt arrays into one block and ignores the SDK sentinel,
// so emitting a boundary only pollutes the model prompt with literal garbage.
export function resolveCustomSystemPrompt(prompt: string | undefined): string {
	return prompt ?? "";
}

export function loadOverrideSystemPrompt(path: string | undefined): string {
	if (path === undefined) {
		throw new Error(overrideSystemPromptGuidance(undefined, "the path is not configured"));
	}
	let content: string;
	try {
		content = readFileSync(path, "utf-8");
	} catch (error: unknown) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(overrideSystemPromptGuidance(path, reason));
	}
	if (content.trim().length === 0) {
		throw new Error(overrideSystemPromptGuidance(path, "the file is empty"));
	}
	return resolveCustomSystemPrompt(content);
}
