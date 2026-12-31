import {
	Editor,
	type EditorOptions,
	type EditorTheme,
	isWarpWslSession,
	isWindowsTerminalNativeSession,
	isWindowsTerminalWslSession,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { AppKeybinding, KeybindingsManager } from "../../../core/keybindings.ts";
import { centerInBorder, joinBorderStatus } from "./activity-status.ts";
import type { StatusIndicator } from "./status-indicator.ts";

/** Below this many columns beside a scroll label, only the indicator's spinner is drawn. */
const MIN_STATUS_COLUMNS = 12;

export type CustomEditorOptions = EditorOptions & {
	/** Render working, compaction, summarization, and retry status in the editor's top border. */
	embedWorkingStatus?: boolean;
};

function configuredPadding(padding: number | undefined): number {
	return Number.isFinite(padding) ? Math.max(0, Math.floor(padding ?? 0)) : 0;
}

/**
 * Custom editor that handles app-level keybindings for coding-agent.
 */
export class CustomEditor extends Editor {
	private keybindings: KeybindingsManager;
	private configuredPaddingX: number;
	private promptPaddingX: number;
	private workingStatusIndicator: StatusIndicator | undefined;
	private activityStatus: (() => readonly string[]) | undefined;
	private replyLabel: string | undefined;
	private scrolledDown = false;
	public readonly embedWorkingStatus: boolean;
	public actionHandlers: Map<AppKeybinding, () => void> = new Map();

	// Special handlers that can be dynamically replaced
	public onEscape?: () => void;
	public onCtrlD?: () => void;
	public onPasteImage?: () => void;
	/** Handler for extension-registered shortcuts. Returns true if handled. */
	public onExtensionShortcut?: (data: string) => boolean;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, options?: CustomEditorOptions) {
		const configuredPaddingX = configuredPadding(options?.paddingX);
		const promptPaddingX = Math.max(2, configuredPaddingX);
		super(tui, theme, { ...options, paddingX: promptPaddingX });
		this.keybindings = keybindings;
		this.configuredPaddingX = configuredPaddingX;
		this.promptPaddingX = promptPaddingX;
		this.embedWorkingStatus = options?.embedWorkingStatus ?? false;
	}

	override getPaddingX(): number {
		return this.configuredPaddingX;
	}

	override setPaddingX(padding: number): void {
		this.configuredPaddingX = configuredPadding(padding);
		this.promptPaddingX = Math.max(2, this.configuredPaddingX);
		super.setPaddingX(this.promptPaddingX);
	}

	override render(width: number): string[] {
		const lines = super.render(width);
		if (width < 5 || this.scrolledDown) return lines;
		return lines.map((line, index) =>
			index === 1 ? `${this.borderColor("❯")} ${line.slice(this.promptPaddingX)}` : line,
		);
	}

	setWorkingStatusIndicator(indicator: StatusIndicator | undefined): void {
		this.workingStatusIndicator = indicator;
	}

	/** Statuses drawn after the indicator, or alone while none is active; read on every render. */
	setActivityStatus(render: () => readonly string[]): void {
		this.activityStatus = render;
	}

	/** Whether the top border has room for the activity statuses: a bound reply label takes it over. */
	showsActivityStatus(): boolean {
		return this.embedWorkingStatus && this.activityStatus !== undefined && !this.replyLabel;
	}

	setReplyLabel(label: string | undefined): void {
		this.replyLabel = label;
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		this.scrolledDown = hiddenLineCount > 0;
		if (this.replyLabel && width >= 5) {
			const label = truncateToWidth(this.replyLabel, width - 4, "…");
			return (
				this.borderColor("── ") +
				label +
				this.borderColor(` ${"─".repeat(Math.max(0, width - visibleWidth(label) - 4))}`)
			);
		}
		if (!this.embedWorkingStatus || width <= 0) return super.renderTopBorder(width, hiddenLineCount);

		// The status keeps the middle of the border; the scroll label moves to its start.
		const indicator = this.workingStatusIndicator;
		const scrollLabel = hiddenLineCount > 0 ? `── ↑ ${hiddenLineCount} more ` : "";
		const maxWidth = width - 2 - 2 * Math.max(2, visibleWidth(scrollLabel) + 1);
		if (maxWidth >= (scrollLabel ? MIN_STATUS_COLUMNS : 1)) {
			const working = indicator?.renderInBorder(maxWidth);
			const parts = [...(working ? [working] : []), ...(this.activityStatus?.() ?? [])];
			const status = joinBorderStatus(maxWidth, parts);
			if (status) return centerInBorder(width, status, this.borderColor, scrollLabel);
		}
		if (!indicator) return super.renderTopBorder(width, hiddenLineCount);

		const spinner = indicator.renderSpinnerInBorder(width);
		const rule = Math.max(0, width - visibleWidth(spinner));
		const left = Math.floor(rule / 2);
		const lead = visibleWidth(scrollLabel) <= left ? scrollLabel : "";
		return (
			this.borderColor(lead + "─".repeat(left - visibleWidth(lead))) +
			spinner +
			this.borderColor("─".repeat(rule - left))
		);
	}

	/**
	 * Register a handler for an app action.
	 */
	onAction(action: AppKeybinding, handler: () => void): void {
		this.actionHandlers.set(action, handler);
	}

	handleInput(data: string): void {
		// Check extension-registered shortcuts first
		if (this.onExtensionShortcut?.(data)) {
			return;
		}

		// A remapped completion page key takes precedence over app actions while the menu is open.
		if (
			this.isShowingAutocomplete() &&
			(this.keybindings.matches(data, "tui.select.pageUp") || this.keybindings.matches(data, "tui.select.pageDown"))
		) {
			super.handleInput(data);
			return;
		}

		// Windows Terminal, and Warp on WSL, send an empty bracketed paste for a clipboard bitmap.
		if (
			this.keybindings.matches(data, "app.clipboard.pasteImage") ||
			(data === "\x1b[200~\x1b[201~" &&
				(isWarpWslSession() || isWindowsTerminalWslSession() || isWindowsTerminalNativeSession()))
		) {
			this.onPasteImage?.();
			return;
		}

		// Check app keybindings first

		// Escape/interrupt - only if autocomplete is NOT active
		if (this.keybindings.matches(data, "app.interrupt")) {
			if (!this.isShowingAutocomplete()) {
				// Use dynamic onEscape if set, otherwise registered handler
				const handler = this.onEscape ?? this.actionHandlers.get("app.interrupt");
				if (handler) {
					handler();
					return;
				}
			}
			// Let parent handle escape for autocomplete cancellation
			super.handleInput(data);
			return;
		}

		// Exit (Ctrl+D) - only when editor is empty
		if (this.keybindings.matches(data, "app.exit")) {
			if (this.getText().length === 0) {
				const handler = this.onCtrlD ?? this.actionHandlers.get("app.exit");
				if (handler) handler();
				return;
			}
			// Fall through to editor handling for delete-char-forward when not empty
		}

		// Explicit history bindings take precedence over app actions while the editor is focused.
		// This lets users bind Ctrl+P even though it cycles models by default.
		if (
			this.keybindings.matches(data, "tui.editor.historyPrevious") ||
			this.keybindings.matches(data, "tui.editor.historyNext")
		) {
			super.handleInput(data);
			return;
		}

		// Check all other app actions
		for (const [action, handler] of this.actionHandlers) {
			if (action !== "app.interrupt" && action !== "app.exit" && this.keybindings.matches(data, action)) {
				handler();
				return;
			}
		}

		// Pass to parent for editor handling
		super.handleInput(data);
	}
}
