import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai/compat";
import type { Container, TUI } from "@earendil-works/pi-tui";
import type { AgentAbortSource } from "../../core/agent-abort-provenance.ts";
import { abortedMessageForRendering, isCompactionPause, unrunToolCallText } from "./aborted-error-label.ts";
import type { AssistantMessageComponent } from "./components/assistant-message.ts";
import type { ToolExecutionComponent } from "./components/tool-execution.ts";
import type { SessionRecord } from "./session-client.ts";
import type { StreamingRevealController } from "./streaming-reveal.ts";
import type { ToolArgsRevealController } from "./tool-args-reveal.ts";
import { readToolProgress } from "./tool-progress.ts";
import type { ToolResultRevealController } from "./tool-result-reveal.ts";
import { formatActiveToolWorkingLabel } from "./working-status.ts";

type ToolEvent = Extract<SessionRecord, { type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end" }>;
type HookEvent = Extract<SessionRecord, { type: "tool_hook_status" }>;
type ViewEvent =
	| ToolEvent
	| HookEvent
	| Extract<SessionRecord, { type: "message_start" | "message_end" | "bash_execution_update" }>
	| { readonly type: "message_update"; readonly message: AgentMessage | null };

export interface SessionViewOptions {
	readonly chatContainer: Container;
	readonly ui: Pick<TUI, "requestRender">;
	readonly streamingReveal: StreamingRevealController;
	readonly toolArgsReveal: ToolArgsRevealController;
	readonly toolResultReveal: ToolResultRevealController;
	/** Replay and live events must resolve the same pending cards. */
	readonly pendingTools: Map<string, ToolExecutionComponent>;
	readonly toolOutputExpanded: boolean;
	readonly smoothStreaming: boolean;
	readonly retryAttempt: number;
	readonly currentAbortSource: AgentAbortSource | undefined;
	createAssistant(): AssistantMessageComponent;
	createTool(name: string, id: string, args: unknown): ToolExecutionComponent;
	streamingComponent: AssistantMessageComponent | undefined;
	syncTrailingAssistantText(message: AssistantMessage, firstToolIndex: number, head: AssistantMessage): void;
	clearAssistantTextSegments(): void;
	clearPendingTools(): void;
	clearRetry(): void;
	isRetryable(message: AssistantMessage): boolean;
	recordProviderError(message: string): void;
	addContinuityNotice(message: AssistantMessage): void;
	showDiagnostics(message: AssistantMessage): void;
	showThinkingDropNotice(message: AssistantMessage): Promise<void>;
	showCacheMissNotice(message: AssistantMessage): Promise<void>;
	invalidateFooter(): void;
	toolStarted(event: Extract<ToolEvent, { type: "tool_execution_start" }>): void;
	toolEnded(event: Extract<ToolEvent, { type: "tool_execution_end" }>): void;
	toolActivity(id: string, label: string): void;
	toolHookStatus(event: HookEvent): void;
}

function getStreamingToolCallPartialJson(content: unknown): string | undefined {
	if (typeof content !== "object" || content === null || !("partialJson" in content)) return undefined;
	return typeof content.partialJson === "string" ? content.partialJson : undefined;
}

/** The head owns everything through the first tool call. Later runs stay between their cards. */
export function assistantStreamingHeadMessage(
	message: AssistantMessage,
	firstToolIndex = firstToolCallIndex(message.content),
): AssistantMessage {
	if (firstToolIndex === -1) return message;
	return { ...message, content: message.content.slice(0, firstToolIndex + 1) };
}

export function firstToolCallIndex(content: AssistantMessage["content"]): number {
	for (let index = 0; index < content.length; index++) {
		if (content[index]?.type === "toolCall") return index;
	}
	return -1;
}

function hasVisibleText(content: AssistantMessage["content"]): boolean {
	for (let index = 0; index < content.length; index++) {
		const part = content[index];
		if (part?.type === "text" && part.text.trim()) return true;
	}
	return false;
}

/** Live transcript presentation. The host owns replay, the working row and session-bound notices. */
export class SessionView {
	private readonly options: SessionViewOptions;
	streamingMessage: AssistantMessage | undefined;

	constructor(options: SessionViewOptions) {
		this.options = options;
	}

	private tool(name: string, id: string, args: unknown): ToolExecutionComponent {
		const { pendingTools } = this.options;
		let component = pendingTools.get(id);
		if (!component) {
			component = this.options.createTool(name, id, args);
			component.setExpanded(this.options.toolOutputExpanded);
			this.options.chatContainer.addChild(component);
			pendingTools.set(id, component);
		}
		return component;
	}

	handleEvent(event: ViewEvent): void | Promise<void> {
		const view = this.options;
		switch (event.type) {
			case "message_start": {
				if (event.message.role !== "assistant") return;
				const component = view.createAssistant();
				view.streamingComponent = component;
				component.setExpanded(view.toolOutputExpanded);
				this.streamingMessage = event.message;
				view.chatContainer.addChild(component);
				view.streamingReveal.begin(component, assistantStreamingHeadMessage(event.message));
				view.ui.requestRender();
				return;
			}
			case "message_update": {
				if (!view.streamingComponent || event.message?.role !== "assistant") return;
				if (hasVisibleText(event.message.content)) view.clearRetry();
				this.streamingMessage = event.message;
				// One head per update: the reveal and the trailing-text sync write the same object.
				const firstToolIndex = firstToolCallIndex(event.message.content);
				const head = assistantStreamingHeadMessage(event.message, firstToolIndex);
				view.streamingReveal.setTarget(head);
				for (const content of this.streamingMessage.content) {
					if (content.type !== "toolCall") continue;
					const component = this.tool(content.name, content.id, content.arguments);
					const partialJson = getStreamingToolCallPartialJson(content);
					if (partialJson && view.smoothStreaming) {
						view.toolArgsReveal.update(content.id, component, partialJson);
					} else {
						view.toolArgsReveal.finish(content.id);
						component.updateArgs(content.arguments);
					}
				}
				view.syncTrailingAssistantText(event.message, firstToolIndex, head);
				view.ui.requestRender();
				return;
			}
			case "message_end":
				if (event.message.role === "user") return;
				if (view.streamingComponent && event.message.role === "assistant") return this.finishAssistant(event.message);
				view.ui.requestRender();
				return;
			case "bash_execution_update":
				// The bash execution callback handles TUI output rendering.
				return;
			case "tool_execution_start": {
				// Nested calls (made through ctx.executeTool()) are shown inside their parent's row.
				if (event.parentToolCallId) return;
				view.toolStarted(event);
				const component = this.tool(event.toolName, event.toolCallId, event.args);
				if (!view.toolArgsReveal.flush(event.toolCallId, event.args)) component.updateArgs(event.args);
				component.markExecutionStarted();
				view.ui.requestRender();
				return;
			}
			case "tool_hook_status":
				view.toolHookStatus(event);
				return;
			case "tool_execution_update": {
				const component = view.pendingTools.get(event.toolCallId);
				if (!component) return;
				if (!view.toolResultReveal.update(event.toolCallId, component, event.partialResult)) {
					component.updateResult({ ...event.partialResult, isError: false }, true);
				}
				const activity = readToolProgress(event.partialResult.details)?.activity;
				if (activity) {
					view.toolActivity(event.toolCallId, formatActiveToolWorkingLabel(event.toolName, { command: activity }));
				}
				view.ui.requestRender();
				return;
			}
			case "tool_execution_end": {
				if (event.parentToolCallId) return;
				view.toolEnded(event);
				view.toolArgsReveal.finish(event.toolCallId);
				const component = this.tool(event.toolName, event.toolCallId, {});
				view.toolResultReveal.finish(event.toolCallId);
				component.updateResult({ ...event.result, isError: event.isError });
				view.pendingTools.delete(event.toolCallId);
				view.ui.requestRender();
				return;
			}
		}
	}

	private async finishAssistant(message: AssistantMessage): Promise<void> {
		const view = this.options;
		this.streamingMessage = message;
		view.streamingReveal.stop();
		for (const content of message.content) {
			if (content.type !== "toolCall") continue;
			const component = view.pendingTools.get(content.id);
			if (component && !view.toolArgsReveal.flush(content.id, content.arguments)) {
				component.updateArgs(content.arguments);
			}
		}
		view.toolArgsReveal.flushAll();
		const rendered = abortedMessageForRendering(message, view.retryAttempt, view.currentAbortSource);
		if (view.isRetryable(rendered)) {
			view.recordProviderError(rendered.errorMessage ?? "");
		} else if (rendered.stopReason === "stop" || rendered.stopReason === "toolUse") {
			view.clearRetry();
		}
		const firstToolIndex = firstToolCallIndex(rendered.content);
		view.syncTrailingAssistantText(rendered, firstToolIndex, assistantStreamingHeadMessage(rendered, firstToolIndex));
		view.clearAssistantTextSegments();
		view.addContinuityNotice(rendered);
		if (message.stopReason === "aborted" || message.stopReason === "error") {
			const text = unrunToolCallText(rendered);
			for (const component of view.pendingTools.values()) {
				component.updateResult({
					content: [{ type: "text", text }],
					isError: !isCompactionPause(rendered),
				});
			}
			view.clearPendingTools();
		} else {
			// Args are now complete - trigger diff computation for edit tools.
			for (const component of view.pendingTools.values()) component.setArgsComplete();
			view.showDiagnostics(message);
			// Thinking-drop notices compare with the previous response only on the live path.
			await view.showThinkingDropNotice(message);
			await view.showCacheMissNotice(this.streamingMessage);
		}
		view.streamingComponent = undefined;
		this.streamingMessage = undefined;
		view.invalidateFooter();
		view.ui.requestRender();
	}
}
