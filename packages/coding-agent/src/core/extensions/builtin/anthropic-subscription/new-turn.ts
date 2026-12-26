import type { Message } from "@earendil-works/pi-ai";

type UserMessage = Extract<Message, { role: "user" }>;

/**
 * Splits a context into the history and the new turn: every user message after the last answer or tool result, not only
 * the last one. senpi adds hidden messages beside the user's own, and a request left in the history would look answered
 * (senpi#9756). A context that ends on anything but a user message has no new turn.
 */
export function splitNewTurn(messages: readonly Message[]): { historyLength: number; newTurn: UserMessage[] } {
	if (messages.at(-1)?.role !== "user") return { historyLength: messages.length, newTurn: [] };
	const historyLength =
		messages.findLastIndex((message) => message.role === "assistant" || message.role === "toolResult") + 1;
	const newTurn = messages.slice(historyLength).filter((message) => message.role === "user");
	return { historyLength, newTurn };
}
