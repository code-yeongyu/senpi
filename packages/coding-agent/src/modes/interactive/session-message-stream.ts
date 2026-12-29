import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AttachRecord } from "./attach-client.ts";
import type { SessionRecord } from "./session-client.ts";

/** The attachment baseline and live records use the same stream. Only the unfinished message crosses the cut. */
export class SessionMessageStream {
	private active: AssistantMessage | null = null;

	get current(): AssistantMessage | undefined {
		return this.active ?? undefined;
	}

	clear(): void {
		this.active = null;
	}

	accept(record: AttachRecord): SessionRecord {
		if (record.type === "message_start") this.active = record.message.role === "assistant" ? record.message : null;
		if (record.type === "message_end" || record.type === "agent_end") this.clear();
		if (record.type !== "message_update") return record;
		this.active = accumulate(this.active, record);
		return { ...record, message: this.active };
	}
}

function accumulate(active: AssistantMessage | null, update: Extract<AttachRecord, { type: "message_update" }>) {
	if (update.message) return update.message;
	if (!active) return null;
	// Keep the snapshot and earlier updates stable when a batch arrives in one turn.
	const content = active.content.slice();
	const event = update.assistantMessageEvent;
	switch (event.type) {
		case "text_start":
			content[event.contentIndex] = { type: "text", text: "" };
			break;
		case "thinking_start":
			content[event.contentIndex] = { type: "thinking", thinking: "" };
			break;
		case "text_delta": {
			const part = content[event.contentIndex];
			content[event.contentIndex] =
				part?.type === "text" ? { ...part, text: part.text + event.delta } : { type: "text", text: event.delta };
			break;
		}
		case "thinking_delta": {
			const part = content[event.contentIndex];
			content[event.contentIndex] =
				part?.type === "thinking"
					? { ...part, thinking: part.thinking + event.delta }
					: { type: "thinking", thinking: event.delta };
			break;
		}
		case "toolcall_start":
			content[event.contentIndex] = { type: "toolCall", id: event.id, name: event.toolName, arguments: {} };
			break;
		case "toolcall_end":
			content[event.contentIndex] = event.toolCall;
			break;
	}
	return { ...active, content, usage: update.usage };
}
