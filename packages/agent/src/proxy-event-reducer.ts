import {
	type AssistantMessage,
	type AssistantMessageEvent,
	parseStreamingJson,
	StreamingJsonAccumulator,
	type ToolCall,
} from "@earendil-works/pi-ai";
import type { ProxyAssistantMessageEvent } from "./proxy.ts";

/** The parser of each tool call still streaming, by content index. */
export type ProxyArgumentParsers = Map<number, StreamingJsonAccumulator<ToolCall["arguments"]>>;

function updateArguments(
	partial: AssistantMessage,
	contentIndex: number,
	content: ToolCall,
	argumentParsers: ProxyArgumentParsers,
	update: { append: string } | { replace: string },
): void {
	const parser = argumentParsers.get(contentIndex) ?? new StreamingJsonAccumulator<ToolCall["arguments"]>();
	argumentParsers.set(contentIndex, parser);
	content.arguments = ("append" in update ? parser.append(update.append) : parser.replace(update.replace)) || {};
	(content as ToolCall & { partialJson: string }).partialJson = parser.raw;
	partial.content[contentIndex] = { ...content }; // Trigger reactivity
}

/** Gives the calls a cut stream left open the arguments a full parse of their text gives. */
export function settleOpenToolCalls(partial: AssistantMessage, argumentParsers: ProxyArgumentParsers): void {
	for (const [contentIndex, parser] of argumentParsers) {
		const content = partial.content[contentIndex];
		if (content?.type === "toolCall") content.arguments = parseStreamingJson(parser.raw) || {};
	}
}

/**
 * Process a proxy event and update the partial message.
 */
export function processProxyEvent(
	proxyEvent: ProxyAssistantMessageEvent,
	partial: AssistantMessage,
	argumentParsers: ProxyArgumentParsers,
): AssistantMessageEvent | undefined {
	switch (proxyEvent.type) {
		case "start":
			return { type: "start", partial };

		case "text_start":
			partial.content[proxyEvent.contentIndex] = { type: "text", text: "" };
			return { type: "text_start", contentIndex: proxyEvent.contentIndex, partial };

		case "text_delta": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "text") {
				content.text += proxyEvent.delta;
				return {
					type: "text_delta",
					contentIndex: proxyEvent.contentIndex,
					delta: proxyEvent.delta,
					partial,
				};
			}
			throw new Error("Received text_delta for non-text content");
		}

		case "text_end": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "text") {
				content.textSignature = proxyEvent.contentSignature;
				return {
					type: "text_end",
					contentIndex: proxyEvent.contentIndex,
					content: content.text,
					partial,
				};
			}
			throw new Error("Received text_end for non-text content");
		}

		case "thinking_start":
			partial.content[proxyEvent.contentIndex] = { type: "thinking", thinking: "" };
			return { type: "thinking_start", contentIndex: proxyEvent.contentIndex, partial };

		case "thinking_delta": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "thinking") {
				content.thinking += proxyEvent.delta;
				return {
					type: "thinking_delta",
					contentIndex: proxyEvent.contentIndex,
					delta: proxyEvent.delta,
					partial,
				};
			}
			throw new Error("Received thinking_delta for non-thinking content");
		}

		case "thinking_end": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "thinking") {
				content.thinkingSignature = proxyEvent.contentSignature;
				return {
					type: "thinking_end",
					contentIndex: proxyEvent.contentIndex,
					content: content.thinking,
					partial,
				};
			}
			throw new Error("Received thinking_end for non-thinking content");
		}

		case "toolcall_start":
			partial.content[proxyEvent.contentIndex] = {
				type: "toolCall",
				id: proxyEvent.id,
				name: proxyEvent.toolName,
				arguments: {},
				partialJson: "",
			} satisfies ToolCall & { partialJson: string } as ToolCall;
			argumentParsers.set(proxyEvent.contentIndex, new StreamingJsonAccumulator());
			return { type: "toolcall_start", contentIndex: proxyEvent.contentIndex, partial };

		case "toolcall_delta": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "toolCall") {
				updateArguments(partial, proxyEvent.contentIndex, content, argumentParsers, { append: proxyEvent.delta });
				return {
					type: "toolcall_delta",
					contentIndex: proxyEvent.contentIndex,
					delta: proxyEvent.delta,
					partial,
				};
			}
			throw new Error("Received toolcall_delta for non-toolCall content");
		}

		case "message_tool_arguments_reset": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type !== "toolCall")
				throw new Error("Received message_tool_arguments_reset for non-toolCall content");
			updateArguments(partial, proxyEvent.contentIndex, content, argumentParsers, {
				replace: proxyEvent.rawArgumentPrefix,
			});
			return undefined;
		}

		case "toolcall_end": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "toolCall") {
				const raw = argumentParsers.get(proxyEvent.contentIndex)?.raw;
				argumentParsers.delete(proxyEvent.contentIndex);
				if (!proxyEvent.toolCall && raw !== undefined) content.arguments = parseStreamingJson(raw) || {};
				const toolCall = proxyEvent.toolCall ?? content;
				delete (toolCall as ToolCall & { partialJson?: string }).partialJson;
				partial.content[proxyEvent.contentIndex] = toolCall;
				return {
					type: "toolcall_end",
					contentIndex: proxyEvent.contentIndex,
					toolCall,
					partial,
				};
			}
			return undefined;
		}

		case "done":
			settleOpenToolCalls(partial, argumentParsers);
			partial.stopReason = proxyEvent.reason;
			partial.usage = proxyEvent.usage;
			if (proxyEvent.providerThinkingLevel !== undefined) {
				partial.providerThinkingLevel = proxyEvent.providerThinkingLevel;
			}
			return { type: "done", reason: proxyEvent.reason, message: partial };

		case "error":
			settleOpenToolCalls(partial, argumentParsers);
			partial.stopReason = proxyEvent.reason;
			partial.errorMessage = proxyEvent.errorMessage;
			partial.usage = proxyEvent.usage;
			if (proxyEvent.providerThinkingLevel !== undefined) {
				partial.providerThinkingLevel = proxyEvent.providerThinkingLevel;
			}
			return { type: "error", reason: proxyEvent.reason, error: partial };

		default: {
			const _exhaustiveCheck: never = proxyEvent;
			console.warn(`Unhandled proxy event type: ${(proxyEvent as { type: string }).type}`);
			return undefined;
		}
	}
}
