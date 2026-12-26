/** Record-compaction primitives of the shared stdio lane (moved verbatim from session-event-writer.ts). */
export type RpcRecord = Record<string, unknown>;
export type CompactDeltaType = "text_delta" | "thinking_delta" | "toolcall_delta";
export const MESSAGE_KEY = "message";
const COMPACT_DELTA_TYPES = new Set<CompactDeltaType>(["text_delta", "thinking_delta", "toolcall_delta"]);

export function compactDelta(
	value: RpcRecord,
): { type: CompactDeltaType; contentIndex: number; delta: string } | undefined {
	if (value.type !== "message_update" || !Object.hasOwn(value, "message")) return undefined;
	const event = value.assistantMessageEvent;
	if (typeof event !== "object" || event === null) return undefined;
	const { type, contentIndex, delta } = event as Record<string, unknown>;
	if (
		typeof type !== "string" ||
		!COMPACT_DELTA_TYPES.has(type as CompactDeltaType) ||
		typeof contentIndex !== "number" ||
		typeof delta !== "string"
	) {
		return undefined;
	}
	return { type: type as CompactDeltaType, contentIndex, delta };
}

/**
 * What an update still says once a newer one of the same message carries the whole message: its own event without the
 * cumulative copies. Every update carries those copies, so keeping them all grows with the square of the blocks
 * (oh-my-openagent#18035). A tool call's start names its call from the partial it loses.
 */
export function supersededUpdate(value: RpcRecord): RpcRecord | undefined {
	const event = value.assistantMessageEvent;
	if (value.type !== "message_update" || value.message == null || typeof event !== "object" || event === null)
		return undefined;
	const { type, contentIndex, partial } = event as Record<string, unknown>;
	if (typeof contentIndex !== "number") return undefined;
	const call =
		type === "toolcall_start" ? (partial as { content?: unknown[] } | null)?.content?.[contentIndex] : undefined;
	const { id, name } = (call ?? {}) as { id?: unknown; name?: unknown };
	return {
		...value,
		message: null,
		assistantMessageEvent: { ...event, partial: null, ...(call ? { id, toolName: name } : {}) },
	};
}

/** The delta-only form of a compact message_update: cumulative snapshot fields blanked, delta kept. */
export function demoteToDeltaOnly(value: RpcRecord): RpcRecord {
	const event = value.assistantMessageEvent as Record<string, unknown>;
	return { ...value, message: null, assistantMessageEvent: { ...event, partial: null } };
}

export function toolUpdateKey(value: RpcRecord): string | undefined {
	return value.type === "tool_execution_update" && typeof value.toolCallId === "string"
		? `tool:${value.toolCallId}`
		: undefined;
}
