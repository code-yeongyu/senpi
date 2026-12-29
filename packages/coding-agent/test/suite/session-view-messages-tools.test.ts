import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Container, TUI } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { AssistantMessageComponent } from "../../src/modes/interactive/components/assistant-message.ts";
import { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import { SessionView } from "../../src/modes/interactive/session-view.ts";
import { StreamingRevealController } from "../../src/modes/interactive/streaming-reveal.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { ToolArgsRevealController } from "../../src/modes/interactive/tool-args-reveal.ts";
import { ToolResultRevealController } from "../../src/modes/interactive/tool-result-reveal.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";

function surface() {
	initTheme("dark");
	const chat = new Container();
	const ui = new TUI(new VirtualTerminal(100, 24));
	const requestRender = vi.spyOn(ui, "requestRender").mockImplementation(() => {});
	const reveal = { getSmoothStreaming: () => false, getSmoothStreamingFps: () => 60, requestRender };
	const toolHookStatus = vi.fn();
	const toolActivity = vi.fn();
	const view = new SessionView({
		chatContainer: chat,
		ui,
		streamingReveal: new StreamingRevealController({ ...reveal, getHideThinkingBlock: () => false }),
		toolArgsReveal: new ToolArgsRevealController(reveal),
		toolResultReveal: new ToolResultRevealController(reveal),
		pendingTools: new Map(),
		streamingComponent: undefined,
		toolOutputExpanded: true,
		smoothStreaming: false,
		retryAttempt: 0,
		currentAbortSource: undefined,
		createAssistant: () => new AssistantMessageComponent(),
		createTool: (name, id, args) => new ToolExecutionComponent(name, id, args, {}, undefined, ui, process.cwd()),
		syncTrailingAssistantText: vi.fn(),
		clearAssistantTextSegments: vi.fn(),
		clearPendingTools: vi.fn(),
		clearRetry: vi.fn(),
		isRetryable: () => false,
		recordProviderError: vi.fn(),
		addContinuityNotice: vi.fn(),
		showDiagnostics: vi.fn(),
		showThinkingDropNotice: async () => {},
		showCacheMissNotice: async () => {},
		invalidateFooter: vi.fn(),
		toolStarted: vi.fn(),
		toolEnded: vi.fn(),
		toolActivity,
		toolHookStatus,
	});
	const rows = () => stripAnsi(chat.render(100).join("\n"));
	return { view, chat, rows, requestRender, toolActivity, toolHookStatus };
}

describe("SessionView live messages and tools", () => {
	it("finishes the streamed card in place, replacing partial output without repeating the assistant", async () => {
		const { view, chat, rows, requestRender, toolActivity, toolHookStatus } = surface();
		const tool = { toolName: "lookup", toolCallId: "call-1" };
		const call = { type: "toolCall", id: tool.toolCallId, name: tool.toolName, arguments: { query: "a" } } as const;
		const text = { type: "text", text: "Checking the catalog" } as const;
		const args = { query: "apricot" };
		try {
			await view.handleEvent({ type: "message_start", message: fauxAssistantMessage([]) });
			await view.handleEvent({ type: "message_update", message: fauxAssistantMessage([text, call]) });
			expect(rows()).toContain(text.text);
			expect(requestRender).toHaveBeenCalledTimes(2);
			const card = chat.children[1];
			if (!(card instanceof ToolExecutionComponent)) throw new Error("Expected a streamed tool card");
			expect(card.presentationSnapshot.state).toMatchObject({ args: call.arguments, expanded: true });

			await view.handleEvent({
				type: "message_end",
				message: fauxAssistantMessage([text, { ...call, arguments: args }], { stopReason: "toolUse" }),
			});
			expect(card.presentationSnapshot.state).toMatchObject({ args, argsComplete: true, executionStarted: false });
			await view.handleEvent({ type: "tool_execution_start", ...tool, args });
			expect(card.presentationSnapshot.state.executionStarted).toBe(true);
			const hook = {
				type: "tool_hook_status",
				...tool,
				phase: "start",
				hookRunId: "hook-1",
				hookName: "PreToolUse",
				extensionPath: "<builtin:catalog>",
				statusMessage: "checking permissions",
				startedAt: 0,
			} as const;
			await view.handleEvent(hook);
			expect(toolHookStatus).toHaveBeenCalledWith(hook);
			await view.handleEvent({
				type: "tool_execution_update",
				...tool,
				args,
				partialResult: {
					content: [{ type: "text", text: "first page" }],
					details: { progress: { startedAt: 0, activity: "reading catalog" } },
				},
			});
			expect(toolActivity).toHaveBeenCalledWith(tool.toolCallId, "Running lookup: reading catalog");
			expect(card.presentationSnapshot.state.isPartial).toBe(true);
			expect(rows()).toContain("first page");
			await view.handleEvent({
				type: "tool_execution_end",
				...tool,
				result: { content: [{ type: "text", text: "three matches" }] },
				isError: false,
			});
			expect(card.presentationSnapshot.state.isPartial).toBe(false);
			expect(chat.children).toHaveLength(2);
			expect(chat.children[1]).toBe(card);
			expect(rows()).toMatch(/Checking the catalog[\s\S]*three matches/);
			expect(rows()).not.toContain("first page");
		} finally {
			chat.dispose();
		}
	});

	it("leaves nested calls and bash deltas to their parent renderers", async () => {
		const { view, chat, requestRender } = surface();
		const nested = { toolName: "lookup", toolCallId: "child", parentToolCallId: "parent" };
		try {
			await view.handleEvent({ type: "tool_execution_start", ...nested, args: {} });
			await view.handleEvent({ type: "bash_execution_update", delta: "terminal output" });
			await view.handleEvent({ type: "tool_execution_end", ...nested, result: { content: [] }, isError: false });
			expect(chat.children).toHaveLength(0);
			expect(requestRender).not.toHaveBeenCalled();
		} finally {
			chat.dispose();
		}
	});
});
