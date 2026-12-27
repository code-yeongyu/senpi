import type { Message } from "@earendil-works/pi-ai";

const LEADING_USER_TURN = "[Earlier messages are not included here.]";

/**
 * Normalizes a summarization request's final message list so strict
 * turn-alternation providers (Gemini) accept it. Gemini rejects a functionCall
 * model turn that follows another model turn, and rejects any conversation
 * whose first turn is not a user turn — both shapes occur in real
 * summarization inputs:
 *
 * - sessions contain adjacent assistant messages (split turns, retries), and
 * - budget pruning / overflow shrinking can drop the leading user message.
 *
 * This runs on the converted LLM message list (after convertToLlm, where
 * context-excluded entries are already dropped and roles are final), and the
 * caller re-runs pair repair on the result. Two repairs, in order:
 *
 * 1. Adjacent assistant messages are merged into one (content concatenated).
 *    Messages with stopReason error/aborted are left alone: downstream
 *    provider transforms drop them, which heals the ordering on its own, and
 *    merging would replay partial content those transforms intentionally
 *    discard. The merged message keeps the first message's metadata
 *    (stopReason, usage): these messages are outbound request payloads only,
 *    where usage is never read and stopReason is consumed solely as the
 *    error/aborted drop filter this merge already excludes.
 * 2. A list that does not start with a user turn gets a short one in front.
 *    Nothing is dropped for it: after a compaction inside a run, the kept part
 *    starts with an assistant message, and no summary holds that part yet.
 */
export function normalizeSummarizationTurnOrder(messages: Message[]): Message[] {
	const merged: Message[] = [];
	for (const message of messages) {
		const previous = merged[merged.length - 1];
		if (previous?.role === "assistant" && message.role === "assistant") {
			const mergedPair = mergeAssistantPair(previous, message);
			if (mergedPair !== undefined) {
				merged[merged.length - 1] = mergedPair;
				continue;
			}
		}
		merged.push(message);
	}
	const start = merged.findIndex((message) => message.role !== "system");
	const first = merged[start];
	if (first === undefined) return merged;
	const conversation = merged.slice(start);
	return first.role === "user"
		? conversation
		: [{ role: "user", content: LEADING_USER_TURN, timestamp: first.timestamp }, ...conversation];
}

function mergeAssistantPair(first: Message, second: Message): Message | undefined {
	if (first.role !== "assistant" || second.role !== "assistant") return undefined;
	if (first.stopReason === "error" || first.stopReason === "aborted") return undefined;
	if (second.stopReason === "error" || second.stopReason === "aborted") return undefined;
	// AssistantMessage.content is an array by type; the runtime check guards
	// against corrupted persisted session data, which arrives unvalidated.
	if (!Array.isArray(first.content) || !Array.isArray(second.content)) return undefined;
	return { ...first, content: [...first.content, ...second.content] };
}
