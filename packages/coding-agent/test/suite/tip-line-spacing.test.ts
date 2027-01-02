import type { TUI } from "@earendil-works/pi-tui";
import { Container, Markdown, Spacer, Text, TuiMainScreen } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { LoggingVirtualTerminal, muxOptions } from "../../../tui/test/mux-scrollback-harness.ts";
import { defaultMarkdownTheme } from "../../../tui/test/test-themes.ts";
import {
	type StatusIndicator,
	WorkingStatusIndicator,
} from "../../src/modes/interactive/components/status-indicator.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { appendStartupHeader } from "../../src/modes/interactive/tips/startup-header.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";

const TIP_BODY = "Tip: Press ctrl+p to rotate favorites.";
const TIP_POINTER = "↳ Want the full story on any tip? Ask about it.";
const TIP_LINE = `${TIP_BODY}\n${TIP_POINTER}`;

type StatusEditor = {
	embedWorkingStatus: boolean;
	setWorkingStatusIndicator: (indicator: StatusIndicator | undefined) => void;
};

type ShowStatusContext = {
	ui: TUI;
	workingStartedAt: number;
	activeStatusIndicator: StatusIndicator | undefined;
	activeWorkingIndicatorEmbedded: boolean;
	statusContainer: Container;
	defaultEditor: StatusEditor;
	editor: StatusEditor;
	resolveTurnWorkingTip: () => { line: string; tipId: string };
};

const showStatusIndicator = (
	InteractiveMode.prototype as unknown as {
		showStatusIndicator(this: ShowStatusContext, indicator: StatusIndicator): void;
	}
).showStatusIndicator;

function renderedLines(container: Container): string[] {
	return container.render(120).map((line) => stripAnsi(line).trim());
}

function showWorkingTip(embedWorkingStatus: boolean, indicator: StatusIndicator, ui: TUI): Container {
	const editor: StatusEditor = { embedWorkingStatus, setWorkingStatusIndicator: vi.fn() };
	const statusContainer = new Container();
	showStatusIndicator.call(
		{
			ui,
			workingStartedAt: 0,
			activeStatusIndicator: undefined,
			activeWorkingIndicatorEmbedded: false,
			statusContainer,
			defaultEditor: editor,
			editor,
			resolveTurnWorkingTip: () => ({ line: TIP_LINE, tipId: "favorites" }),
		},
		indicator,
	);
	return statusContainer;
}

describe("tip line spacing", () => {
	// senpi#10036: once a draft has scrolled into a pane's history, a viewport repaint cannot replace it.
	it.each([9, 10, 11])("keeps a streamed table intact above the working tip in a %i-row pane", async (rows) => {
		initTheme("dark");
		const terminal = new LoggingVirtualTerminal(97, rows);
		const ui = new TuiMainScreen(terminal, muxOptions());
		const indicator = new WorkingStatusIndicator(ui, "Working");
		try {
			const status = showWorkingTip(true, indicator, ui);
			const answer = new Markdown("", 0, 0, defaultMarkdownTheme);
			ui.addChild(new Text("prior history\nquestion", 0, 0));
			ui.addChild(answer);
			ui.addChild(status);
			ui.addChild(new Text("\nWorking\neditor\nborder\nmodel\nactivity", 0, 0));
			ui.start();
			ui.setScrollbackReplayHold(true);
			ui.renderNow();
			terminal.clearWrites();

			const header = "Intro\n\n| Name | ID |\n| --- ";
			answer.setText(header, true);
			ui.renderNow();
			const ids = Array.from({ length: 14 }, (_, i) => `item-${i + 1}`);
			answer.setText(`${header}| --- |\n${ids.map((id) => `| ${id} | ok |`).join("\n")}`);
			ui.renderNow();
			ui.setScrollbackReplayHold("until-input");
			status.clear();
			ui.renderNow();
			await terminal.flush();

			const history = terminal.getScrollBuffer().join("\n");
			expect(history.match(/item-\d+/g)).toEqual(ids);
			expect(history.match(/┌/g)).toHaveLength(1);
			expect(history).not.toContain("| Name |");
			expect(history.match(/prior history/g)).toHaveLength(1);
			expect(history.match(/editor/g)).toHaveLength(1);
			expect(terminal.getWrites()).not.toContain("\x1b[3J");
		} finally {
			indicator.dispose();
			ui.stop();
		}
	});

	it("separates the startup tip from the header with exactly one blank line", () => {
		const container = new Container();
		const setVisible = appendStartupHeader(container, new Text("pi v2026.7.27\nctrl+c to interrupt", 1, 0), TIP_LINE);

		const visible = ["", "pi v2026.7.27", "ctrl+c to interrupt", "", TIP_BODY, TIP_POINTER, ""];
		expect(renderedLines(container)).toEqual(visible);
		setVisible?.(false);
		expect(renderedLines(container)).toEqual(["", "pi v2026.7.27", "ctrl+c to interrupt", ""]);
		setVisible?.(true);
		expect(renderedLines(container)).toEqual(visible);
	});

	it("adds no blank line to the startup header when there is no tip", () => {
		const container = new Container();
		appendStartupHeader(container, new Text("pi v2026.7.27", 1, 0), undefined);

		expect(renderedLines(container)).toEqual(["", "pi v2026.7.27", ""]);
	});

	it("opens the status row with a blank line when the spinner is embedded in the editor", () => {
		initTheme("dark");
		const ui = new TuiMainScreen(new LoggingVirtualTerminal(120, 24));
		const indicator = new WorkingStatusIndicator(ui, "Working");
		try {
			expect(renderedLines(showWorkingTip(true, indicator, ui))).toEqual(["", TIP_BODY, TIP_POINTER]);
		} finally {
			indicator.dispose();
		}
	});

	it("separates the working tip from a standalone spinner row with one blank line", () => {
		initTheme("dark");
		const terminal = new LoggingVirtualTerminal(120, 24);
		const ui = new TuiMainScreen(terminal);
		const indicator = new WorkingStatusIndicator(ui, "Working");
		try {
			const statusContainer = showWorkingTip(false, indicator, ui);
			const wrapper = statusContainer.children[0];
			expect(wrapper).toBeInstanceOf(Container);
			expect((wrapper as Container).children[1]).toBeInstanceOf(Spacer);

			const lines = renderedLines(statusContainer);
			const tipIndex = lines.indexOf(TIP_BODY);
			expect(tipIndex).toBeGreaterThan(1);
			expect(lines[tipIndex - 1]).toBe("");
			expect(lines[tipIndex - 2]).toContain("Working");
			terminal.resize(120, 10);
			expect(renderedLines(statusContainer)).toEqual(lines.slice(0, tipIndex - 1));
			terminal.resize(120, 24);
			expect(renderedLines(statusContainer)).toEqual(lines);
		} finally {
			indicator.dispose();
		}
	});
});
