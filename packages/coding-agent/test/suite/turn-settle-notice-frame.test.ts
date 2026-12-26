import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Container, Text, TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import type { AgentSessionEvent } from "../../src/core/agent-session.ts";
import type { ExtensionAPI } from "../../src/index.ts";
import { IdleStatus } from "../../src/modes/interactive/components/status-indicator.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, type Harness } from "./harness.ts";

// Contract: the status notice an extension posts from agent_end (the tps usage line) and the removal of the Working
// dock at agent_idle reach the main screen in one frame, even when a render tick lands between the two updates. Drawn
// apart, the taller frame in between pushes rows into the terminal's scrollback that the dock removal then leaves blank.

type ModeMethods = {
	subscribeToAgent(this: object): void;
	handleEvent(this: object, event: AgentSessionEvent): Promise<void>;
	showExtensionNotify(this: object, message: string, type?: "info" | "warning" | "error"): void;
	showStatus(this: object, message: string): void;
	clearStatusIndicator(this: object, kind?: string): void;
};

const mode = InteractiveMode.prototype as unknown as ModeMethods;
const FORWARDED = new Set(["agent_start", "turn_start", "turn_end", "agent_end", "agent_settled", "agent_idle"]);
const NOTICE = "TPS 42.0 tok/s. Cache hit 50.0%, 1.0s";
const EDITOR = ["> editor", "  footer one", "  footer two"];

function workingDock(statusContainer: Container): { kind: "working"; dispose(): void } {
	statusContainer.clear();
	statusContainer.addChild(new Text("Working...\n  .\n  .\n  .", 0, 0));
	return { kind: "working", dispose: vi.fn() };
}

function mountSurface(harness: Harness, ui: TUI): { surface: object; idle: Promise<void> } {
	const chatContainer = new Container();
	for (let row = 1; row <= 20; row++) chatContainer.addChild(new Text(`transcript row ${row}`, 0, 0));
	const statusContainer = new Container();
	ui.addChild(chatContainer);
	ui.addChild(statusContainer);
	ui.addChild(new Text(EDITOR.join("\n"), 0, 0));
	const idle = Promise.withResolvers<void>();
	const surface = {
		session: {
			subscribe: (listener: (event: AgentSessionEvent) => unknown) =>
				harness.session.subscribe((event) => (FORWARDED.has(event.type) ? listener(event) : undefined)),
		},
		unsubscribe: undefined,
		agentSubscriptionGeneration: 0,
		isInitialized: true,
		ui,
		chatContainer,
		statusContainer,
		activeStatusIndicator: workingDock(statusContainer),
		activeWorkingIndicatorEmbedded: false,
		pendingUserInputs: [],
		workingVisible: true,
		options: { tuiMode: "regular" },
		idleStatus: new IdleStatus(),
		settingsManager: { getShowTerminalProgress: () => false },
		footer: { invalidate: vi.fn() },
		turnWorkingTip: { resetForNewTurn: vi.fn() },
		streamingReveal: { stop: vi.fn() },
		toolResultReveal: { stop: vi.fn() },
		showLifecycleStatus: vi.fn(),
		showRestoredPendingInputs: vi.fn(),
		clearPendingTools: vi.fn(),
		clearActiveToolExecutionStatus: vi.fn(),
		clearToolHookStatuses: vi.fn(),
		detachAssistantTextSegments: vi.fn(),
		showWorkingStatusIndicator(this: { activeStatusIndicator: unknown }) {
			this.activeStatusIndicator = workingDock(statusContainer);
		},
		checkShutdownRequested: async () => idle.resolve(),
		subscribeToAgent: mode.subscribeToAgent,
		handleEvent: mode.handleEvent,
		showExtensionNotify: mode.showExtensionNotify,
		showStatus: mode.showStatus,
		clearStatusIndicator: mode.clearStatusIndicator,
	};
	return { surface, idle: idle.promise };
}

describe("a turn-end notice and the Working dock removal", () => {
	const harnesses: Harness[] = [];
	beforeAll(() => {
		initTheme("dark");
	});
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("reach the main screen in one frame when a render tick lands between them", async () => {
		const terminal = new VirtualTerminal(60, 12);
		const ui = new TUI(terminal, { muxDetector: () => false });
		let surface: object | undefined;
		let between: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("agent_end", async () => {
						// The tps extension's ctx.ui.notify in the TUI, then the render tick the 16 ms throttle can fire
						// before agent_idle.
						if (surface) mode.showExtensionNotify.call(surface, NOTICE, "info");
						ui.renderNow();
						await terminal.flush();
						between = terminal.getViewport().map((row) => row.trimEnd());
					});
				},
			],
		});
		harnesses.push(harness);
		const mounted = mountSurface(harness, ui);
		surface = mounted.surface;
		mode.subscribeToAgent.call(mounted.surface);
		ui.start();
		ui.renderNow();
		await terminal.flush();
		const linesBeforeTurn = terminal.getScrollBuffer().length;

		harness.setResponses([fauxAssistantMessage("done")]);
		await harness.session.prompt("start");
		await mounted.idle;
		ui.renderNow();
		await terminal.flush();
		const rows = terminal.getScrollBuffer().map((row) => row.trimEnd());
		ui.stop();

		expect(between).toContain("Working...");
		expect({
			noticeDrawnWithDock: between.some((row) => row.includes("Cache hit")),
			linesAddedByTurnEnd: rows.length - linesBeforeTurn,
			bottom: rows.slice(-8),
		}).toEqual({
			noticeDrawnWithDock: false,
			linesAddedByTurnEnd: 0,
			// The 4-row dock gives way to the 2-row notice, so 2 rows go blank.
			bottom: ["transcript row 20", "", ` ${NOTICE}`, ...EDITOR, "", ""],
		});
	});
});
