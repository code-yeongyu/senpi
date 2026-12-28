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
 * (oh-my-openagent#18035). A tool call's start has no such form: only its partial names the call.
 */
export function supersededUpdate(value: RpcRecord): RpcRecord | undefined {
	const event = value.assistantMessageEvent;
	if (value.type !== "message_update" || value.message == null || typeof event !== "object" || event === null)
		return undefined;
	const { type, contentIndex } = event as Record<string, unknown>;
	return type === "toolcall_start" || typeof contentIndex !== "number" ? undefined : demoteToDeltaOnly(value);
}

const REPEATS_THE_MESSAGE = /^(?:text|thinking)_(?:start|delta|end)$/;

/**
 * An update as it goes to clients. Its `message` already is the whole message so far; `assistantMessageEvent.partial`
 * repeats it, so with many blocks half of everything sent and held was that copy (oh-my-openagent#18035). For text and
 * thinking no client reads the copy. A tool call keeps it: the desktop app shows the growing call from there.
 */
export function withoutRepeatedMessage(value: object): object {
	if (!("type" in value) || value.type !== "message_update" || !("assistantMessageEvent" in value)) return value;
	const event = value.assistantMessageEvent;
	if (typeof event !== "object" || event === null || !("partial" in event) || !("type" in event)) return value;
	if (typeof event.type !== "string" || !REPEATS_THE_MESSAGE.test(event.type)) return value;
	if (!("message" in value) || value.message == null) return value;
	return { ...value, assistantMessageEvent: { ...event, partial: null } };
}

/** An update with its cumulative snapshot fields blanked, its own event kept. */
export function demoteToDeltaOnly(value: RpcRecord): RpcRecord {
	const event = value.assistantMessageEvent as Record<string, unknown>;
	return { ...value, message: null, assistantMessageEvent: { ...event, partial: null } };
}

export function toolUpdateKey(value: RpcRecord): string | undefined {
	return value.type === "tool_execution_update" && typeof value.toolCallId === "string"
		? `tool:${value.toolCallId}`
		: undefined;
}
