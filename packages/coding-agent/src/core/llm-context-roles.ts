import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { dropFailedAssistantTurns, type Message } from "@earendil-works/pi-ai";
import { isContextExcludedCustomMessage } from "./messages.ts";

/** Whether `convertToLlm` sends a message at all: `!!` bash runs and context-excluded custom messages never reach it. */
function reachesLlm(message: AgentMessage): boolean {
	if (message.role === "bashExecution") return !message.excludeFromContext;
	if (message.role === "custom") return !isContextExcludedCustomMessage(message.customType);
	return true;
}

/** The role `convertToLlm` gives a message it sends. */
function llmRole(message: AgentMessage): Message["role"] {
	switch (message.role) {
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return "user";
		case "configurationUpdate":
		case "assistant":
		case "system":
		case "user":
		case "toolResult":
			return message.role;
		default: {
			const exhaustive: never = message;
			return exhaustive;
		}
	}
}

/**
 * The roles of the messages `convertToLlm` keeps, read from roles, stop reasons and tool call ids only (senpi#8783).
 * A session's structure (`getBranchStructure`) holds no content, so its messages must never reach a body converter;
 * this reads it without one. The user turns `convertToLlm` adds after tool results (a user's words, a reply-language
 * note) and the environment context it folds into the next user message are left out: they never change which role
 * ends the context or whether a non-system message is in it.
 */
export function llmContextRoles(messages: AgentMessage[]): Message["role"][] {
	return dropFailedAssistantTurns(messages.filter(reachesLlm)).map(llmRole);
}
