import type { Tool } from "@earendil-works/pi-ai";
import { estimateTotalTokens } from "../../../compaction/overflow-retry.ts";

/** Whether both lists declare the same tools: a registry builds the entries anew for every reader but not their fields. */
function sameTools(left: readonly Tool[], right: readonly Tool[]): boolean {
	return (
		left.length === right.length &&
		left.every((tool, index) => {
			const other = right[index];
			return (
				tool.name === other.name && tool.description === other.description && tool.parameters === other.parameters
			);
		})
	);
}

/**
 * Prices what every request carries besides its messages: the system prompt and the tool list. Both seldom change, so
 * the price is kept until one does (senpi#9703).
 */
export function createRequestOverhead(): (systemPrompt: string, tools: readonly Tool[]) => number {
	let priced: { systemPrompt: string; tools: readonly Tool[]; tokens: number } | undefined;
	return (systemPrompt, tools) => {
		if (priced?.systemPrompt !== systemPrompt || !sameTools(priced.tools, tools)) {
			const content = `${systemPrompt}\n${JSON.stringify(tools)}`;
			priced = { systemPrompt, tools, tokens: estimateTotalTokens([{ role: "user", content, timestamp: 0 }]) };
		}
		return priced.tokens;
	};
}
