import {
	type AutocompleteProvider,
	type AutocompleteSuggestions,
	getKeybindings,
	SelectList,
	type SelectItem,
	type SelectListLayoutOptions,
	type SelectListTheme,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

const PALETTE_SELECT_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 12,
	maxPrimaryColumnWidth: 32,
};

export type CommandPaletteMode = "slash" | "palette";

export interface CommandPaletteOptions {
	/**
	 * `slash` is the non-capturing drawer the editor drives above the composer.
	 * `palette` is the capturing Ctrl+P surface with its own search buffer.
	 */
	mode: CommandPaletteMode;
	selectListTheme: SelectListTheme;
	maxVisible?: number;
	/** Slash mode: render the editor's current slash command-name list. */
	renderSlashMenu?: (width: number) => string[] | undefined;
	/** Slash mode: columns reserved on the left so the box lines up with the composer rail. */
	slashInset?: number;
	/** Slash mode: page-background columns reserved to the right of the editor rail. */
	slashRightGap?: number;
	/** Draws the box border; the real app passes the host theme's border colour. */
	borderStyle?: (text: string) => string;
	/** Slash mode: forward a pointer event to the editor's list. */
	handleSlashMenuMouse?: (event: TuiMouseEvent) => TuiMouseEventResult | undefined;
	/** Palette mode: provider queried with a synthetic leading slash. */
	provider?: Pick<AutocompleteProvider, "getSuggestions">;
	/** Palette mode: a command that needs no arguments runs immediately. */
	executeCommand?: (value: string) => void;
	/** Palette mode: a command that needs arguments leaves `/name ` in the composer. */
	stageCommand?: (value: string) => void;
	/** Palette mode: Escape. The host hides the overlay and restores focus. */
	close?: () => void;
	/** Palette mode: repaint after async suggestions land. */
	onChanged?: () => void;
	/** Palette mode: first row, defaults to `> query`. */
	header?: (query: string) => string;
	/** Palette mode: header title. */
	title?: string;
	/** Palette mode: render one flat list instead of Suggested/Session groups. */
	flat?: boolean;
	/** Palette mode: called when the highlighted item changes. */
	onSelectionChange?: (value: string) => void;
	/** Palette mode: initial search query, e.g. a namespace opened from the slash drawer. */
	initialQuery?: string;
	/** Palette mode: dims the Search placeholder and the typed query. Defaults to `selectListTheme.noMatch`. */
	searchTextStyle?: (text: string) => string;
	/** Palette mode: paints the selected row (already padded to the full inner width). Defaults to terminal ANSI 46. */
	selectedRowStyle?: (text: string) => string;
	paletteView?: (width: number, maxRows: number) => {
		title: string;
		query: string;
		rows: string[];
		selectedRow: number;
		footer?: string[];
	} | undefined;
	handlePaletteInput?: (data: string) => boolean;
	/** Selector mode: pointer events translated into the rendered row area. */
	handlePaletteMouse?: (event: TuiMouseEvent) => boolean;
	/** Exact box height in lines, so entering a nested view never resizes the frame. */
	fixedHeight?: number;
}

/** Printable text in one chunk (a key press, or a paste); undefined for control input. */
function printableText(data: string): string | undefined {
	if (data === "") return undefined;
	for (const char of data) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f) return undefined;
	}
	return data;
}

/**
 * One overlay component for both command surfaces.
 *
 * - `slash` delegates rendering and pointer handling to the editor's existing
 *   SelectList, so filtering, selection and Enter/Tab/Escape semantics are
 *   exactly the inline menu's; the overlay itself never takes focus.
 *   Limitation: the terminal reports pointer events only while mouse capture is
 *   on (the app's default is `whilePending`), so in that mode the non-capturing
 *   drawer is keyboard-only. When capture is active, TUI dispatches the event
 *   here and it is forwarded to the same SelectList.
 * - `palette` owns a search buffer and its own SelectList, built from the same
 *   command provider with a synthetic leading slash. It never edits the draft
 *   until a command is staged.
 */
export class CommandPalette implements Component {
	private readonly options: CommandPaletteOptions;
	private query = "";
	private list: SelectList | undefined;
	private itemsByValue = new Map<string, { value: string; label: string; awaitsArguments: boolean }>();
	private requestId = 0;
	private abort?: AbortController;
	private pendingRefresh: Promise<void> = Promise.resolve();
	private cursorVisible = true;
	private awaitingArguments = false;
	private selectorMode = false;

	constructor(options: CommandPaletteOptions) {
		this.options = options;
		this.query = options.initialQuery ?? "";
		if (options.mode === "palette") void this.refresh();
	}

	get mode(): CommandPaletteMode {
		return this.options.mode;
	}

	getQuery(): string {
		return this.query;
	}

	setCursorVisible(visible: boolean): void {
		if (this.cursorVisible === visible) return;
		this.cursorVisible = visible;
		this.invalidate();
	}

	/** Palette mode: command names currently shown (after the latest, non-stale result). */
	getVisibleValues(): string[] {
		return [...this.itemsByValue.keys()];
	}

	/** Palette mode: resolves when the latest suggestion request has settled. */
	waitForRefresh(): Promise<void> {
		return this.pendingRefresh;
	}

	reload(): Promise<void> {
		return this.refresh();
	}

	render(width: number): string[] {
		const paint = this.options.borderStyle ?? ((text: string) => text);
		if (this.options.mode === "palette") return this.renderPalette(width, paint);
		const available = Math.max(0, Math.floor(width));
		const inset = Math.min(available, Math.max(0, Math.floor(this.options.slashInset ?? 2)));
		const rightGap = Math.min(available - inset, Math.max(0, Math.floor(this.options.slashRightGap ?? 0)));
		const boxWidth = Math.max(3, available - inset - rightGap);
		const inner = Math.max(1, boxWidth - 4);
		// The editor's SelectList already owns the row text, the selected prefix/colour,
		// descriptions and the scroll footer. Re-parsing it here stripped the selected
		// row's ANSI and turned `(1/14)` into a fake command; keep the rendered lines
		// verbatim and only add the box.
		const content = (this.options.renderSlashMenu?.(inner) ?? []).filter(
			(line) => !/^\s*\(\d+\/\d+\)\s*$/u.test(line.replace(/\x1b\[[\d;:]*m/gu, "")),
		);
		const rows = content.map((line) => {
			const withoutPrefix = line.replace(/^((?:\x1b\[[\d;:]*m)*)(?:→ | {2})/u, "$1");
			if (line.includes("→")) {
				const plain = withoutPrefix.replace(/\x1b\[[\d;:]*m/gu, "");
				const clipped = truncateToWidth(plain, inner, "");
				const padded = `${clipped}${" ".repeat(Math.max(0, inner - visibleWidth(clipped)))}`;
				const styled = this.options.selectedRowStyle?.(padded) ?? padded;
				return `${paint("│")} ${styled} ${paint("│")}`;
			}
			const clipped = truncateToWidth(withoutPrefix, inner, "");
			return `${paint("│")} ${clipped}${" ".repeat(Math.max(0, inner - visibleWidth(clipped)))} ${paint("│")}`;
		});
		const box = [paint(`╭${"─".repeat(boxWidth - 2)}╮`), ...rows, paint(`╰${"─".repeat(boxWidth - 2)}╯`)];
		return box.map((line) => " ".repeat(inset) + line + " ".repeat(Math.max(0, available - inset - boxWidth)));
	}

	private renderPalette(width: number, paint: (text: string) => string): string[] {
		const boxWidth = Math.max(3, Math.floor(width));
		const inner = Math.max(1, boxWidth - 4);
		const view = this.options.paletteView?.(inner, this.options.maxVisible ?? 10);
		if (view !== undefined) {
			this.selectorMode = true;
			this.query = view.query;
			const content = [
				`${view.title}${" ".repeat(Math.max(1, inner - view.title.length - 3))}esc`,
				this.renderSearch(inner),
				...view.rows.map((row, index) => {
					const content = view.selectedRow >= 0 ? row.replace(/^(\s*)(?:❯|›|→)\s+/u, "$1") : row;
					const text = `${index === view.selectedRow ? "❯ " : "  "}${content}`;
					const plain = text.replace(/\x1b\[[\d;]*m/gu, "");
					const padded = `${truncateToWidth(plain, inner, "")}${" ".repeat(Math.max(0, inner - visibleWidth(plain)))}`;
					return index === view.selectedRow ? this.selectedRow(padded, inner) : padded;
				}),
				...(view.footer ?? []).map((line) => this.options.selectListTheme.scrollInfo(line)),
			];
			const innerRows = this.options.fixedHeight === undefined ? content.length : Math.max(3, this.options.fixedHeight - 2);
			const body = content.slice(0, innerRows);
			while (body.length < innerRows) body.push("");
			return [
				paint(`╭${"─".repeat(boxWidth - 2)}╮`),
				...body.map((line) => {
					const clipped = truncateToWidth(line, inner, "");
					const padded = `${clipped}${" ".repeat(Math.max(0, inner - visibleWidth(clipped)))}`;
					return `${paint("│")} ${padded} ${paint("│")}`;
				}),
				paint(`╰${"─".repeat(boxWidth - 2)}╯`),
			];
		}
		this.selectorMode = false;
		const sourceItems = this.list?.getItems() ?? [];
		const suggestedValues = new Set(["new", "model", "resume", "sessions", "settings"]);
		const suggestedItems = ["new", "model", "resume", "settings"]
			.map((value) => sourceItems.find((item) => item.value === value))
			.filter((item): item is SelectItem => item !== undefined);
		const items = [...suggestedItems, ...sourceItems.filter((item) => !suggestedValues.has(item.value))];
		const selectedIndex = this.list?.getSelectedIndex() ?? 0;
		const search = this.renderSearch(inner);
		const title = this.options.title ?? "Commands";
		const lines = [
			`${title}${" ".repeat(Math.max(1, inner - title.length - 3))}esc`,
			search,
			...(this.awaitingArguments
				? [this.options.selectListTheme.noMatch("  Type arguments, Enter to run")]
				: this.renderGroupedItems(items, sourceItems, selectedIndex, inner)),
		];
		const innerRows = this.options.fixedHeight === undefined ? lines.length : Math.max(3, this.options.fixedHeight - 2);
		const body = lines.slice(0, innerRows);
		while (body.length < innerRows) body.push("");
		const rows = body.map((line) => {
			const clipped = truncateToWidth(line, inner, "");
			const padded = `${clipped}${" ".repeat(Math.max(0, inner - visibleWidth(clipped)))}`;
			return `${paint("│")} ${padded} ${paint("│")}`;
		});
		return [paint(`╭${"─".repeat(boxWidth - 2)}╮`), ...rows, paint(`╰${"─".repeat(boxWidth - 2)}╯`)];
	}


	private renderGroupedItems(
		items: readonly SelectItem[],
		sourceItems: readonly SelectItem[],
		selectedIndex: number | undefined,
		width: number,
	): string[] {
		if (items.length === 0) return [this.options.selectListTheme.noMatch("  No matching commands")];
		const suggestedValues = new Set(["new", "model", "resume", "sessions", "settings"]);
		const maxVisible = this.options.maxVisible ?? 10;
		const selection = selectedIndex ?? 0;
		const startIndex = Math.max(0, Math.min(selection - Math.floor(maxVisible / 2), items.length - maxVisible));
		const endIndex = Math.min(startIndex + maxVisible, items.length);
		const visibleItems = items.slice(startIndex, endIndex);
		const suggested = visibleItems.filter((item) => suggestedValues.has(item.value));
		const session = visibleItems.filter((item) => !suggestedValues.has(item.value));
		const groups = this.options.flat
			? [{ heading: undefined, group: visibleItems }]
			: [
					{ heading: "Suggested", group: suggested },
					{ heading: "Session", group: session },
				];
		const result: string[] = [];
		if (startIndex > 0) result.push(this.options.selectListTheme.scrollInfo("  ↑ More commands"));
		for (const { heading, group } of groups) {
			if (group.length === 0) continue;
			if (heading !== undefined) result.push(this.options.selectListTheme.noMatch(`  ${heading}`));
			for (const item of group) {
				const active = sourceItems.indexOf(item) === selection;
				const title = this.options.flat ? item.label : `/${item.value}`;
				const description = item.description?.replace(/[\r\n]+/gu, " ").trim() ?? "";
				const shortcut = item.value === "new" ? "⌘N" : item.value === "model" ? "⌘L" : item.value === "resume" || item.value === "sessions" ? "⌘O" : item.value === "settings" ? "⌘," : "";
				const prefix = ` ${active ? "❯" : " "} `;
				const shortcutWidth = visibleWidth(shortcut);
				const contentWidth = Math.max(1, width - visibleWidth(prefix) - shortcutWidth - (shortcut ? 1 : 0));
				const titleWidth = Math.min(18, contentWidth, Math.max(12, visibleWidth(title)));
				const label = truncateToWidth(title, titleWidth, "…");
				const descriptionWidth = Math.max(0, contentWidth - visibleWidth(label) - (description ? 2 : 0));
				const detail = descriptionWidth > 0 && description ? this.options.selectListTheme.description(truncateToWidth(description, descriptionWidth, "…")) : "";
				const content = `${prefix}${label}${detail ? `  ${detail}` : ""}`;
				const trailing = shortcut
					? `${" ".repeat(Math.max(1, width - visibleWidth(content) - shortcutWidth))}${shortcut}`
					: "";
				const text = `${content}${trailing}`;
				result.push(active ? this.selectedRow(text, width) : text);
			}
		}
		if (endIndex < items.length) result.push(this.options.selectListTheme.scrollInfo("  ↓ More commands"));
		return result;
	}

	private renderSearch(width: number): string {
		const dim = this.options.searchTextStyle ?? this.options.selectListTheme.noMatch;
		const caret = this.cursorVisible ? "█" : " ";
		const placeholder = dim("Search");
		const query = dim(this.query);
		const field = this.query.length === 0
			? `${this.options.selectListTheme.selectedText(caret)}${placeholder}`
			: `${placeholder}${this.options.selectListTheme.selectedText("  ")}${query}${this.options.selectListTheme.selectedText(caret)}`;
		return `${truncateToWidth(field, width, "")}${" ".repeat(Math.max(0, width - visibleWidth(field)))}`;
	}

	private selectedRow(text: string, width: number): string {
		const plain = text.replace(/\x1b\[[\d;]*m/gu, "");
		const padded = `${truncateToWidth(plain, width, "")}${" ".repeat(Math.max(0, width - visibleWidth(plain)))}`;
		const style = this.options.selectedRowStyle;
		if (style !== undefined) {
			// A leading 22m clears a faint inherited from the scrim, so the theme background wins.
			return `\x1b[22m${style(padded)}\x1b[22m\x1b[49m\x1b[39m`;
		}
		return `\x1b[46m\x1b[30m${padded}\x1b[0m`;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.options.mode === "slash") {
			const width = Math.max(0, Math.floor(event.width));
			const inset = Math.min(width, Math.max(0, Math.floor(this.options.slashInset ?? 2)));
			const rightGap = Math.min(width - inset, Math.max(0, Math.floor(this.options.slashRightGap ?? 0)));
			const contentX = inset + 2;
			const contentWidth = Math.max(0, width - inset - rightGap - 4);
			if (event.x < contentX || event.x >= contentX + contentWidth || event.y < 1) {
				return { handled: true, focus: false };
			}
			const result = this.options.handleSlashMenuMouse?.({
				...event,
				x: event.x - contentX,
				y: event.y - 1,
				width: contentWidth,
			});
			// A pointer press must not move keyboard focus off the composer: the slash
			// drawer is non-capturing, so the editor keeps owning every key.
			return result === undefined ? undefined : { ...result, focus: false };
		}
		if (this.selectorMode) {
			const x = Math.max(0, event.x - 2);
			const y = Math.max(0, event.y - 3);
			const width = Math.max(1, event.width - 4);
			this.options.handlePaletteMouse?.({ ...event, x, y, screenX: x, screenY: y, width });
			return { handled: true, focus: false };
		}
		return this.list?.handleMouse?.({
			...event,
			x: Math.max(0, event.x - 2),
			y: Math.max(0, event.y - 2),
			width: Math.max(1, event.width - 4),
		});
	}

	handleInput(data: string): void {
		if (this.options.mode !== "palette") return;
		if (this.options.handlePaletteInput?.(data)) {
			this.options.onChanged?.();
			return;
		}
		if (this.selectorMode) {
			const kb = getKeybindings();
			if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down") || kb.matches(data, "tui.select.confirm") || kb.matches(data, "tui.select.cancel")) return;
			if (data === "\x7f" || data === "\b") this.query = [...this.query].slice(0, -1).join("");
			else this.query += printableText(data) ?? "";
			this.options.onChanged?.();
			return;
		}
		const kb = getKeybindings();

		if (kb.matches(data, "tui.select.cancel")) {
			this.options.close?.();
			return;
		}
		if (kb.matches(data, "app.commandPalette.show")) {
			this.options.close?.();
			return;
		}
		if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down")) {
			this.list?.handleInput(data);
			this.options.onChanged?.();
			return;
		}
		if (kb.matches(data, "tui.select.confirm")) {
			if (this.awaitingArguments) {
				const value = this.query.trim();
				if (value !== "") this.options.executeCommand?.(value);
				return;
			}
			this.activateSelected();
			return;
		}
		if (data === "\x7f" || data === "\b") {
			if (this.query.length === 0) return;
			this.query = [...this.query].slice(0, -1).join("");
			if (!this.awaitingArguments) void this.refresh();
			else this.options.onChanged?.();
			return;
		}
		const text = printableText(data);
		if (text !== undefined) {
			this.query += text;
			if (this.awaitingArguments) this.options.onChanged?.();
			else void this.refresh();
		}
	}

	invalidate(): void {
		this.list?.invalidate();
	}

	private activateSelected(): void {
		const selected = this.list?.getSelectedItem();
		if (!selected) return;
		if (selected.value.endsWith(":")) {
			this.awaitingArguments = false;
			this.query = selected.value;
			void this.refresh();
			return;
		}
		const item = this.itemsByValue.get(selected.value);
		if (item?.awaitsArguments) {
			this.awaitingArguments = true;
			this.query = `${selected.value} `;
			this.list = undefined;
			this.itemsByValue.clear();
			this.options.onChanged?.();
			return;
		}
		this.awaitingArguments = false;
		this.options.executeCommand?.(selected.value);
	}

	private refresh(): Promise<void> {
		this.pendingRefresh = this.runRefresh();
		return this.pendingRefresh;
	}

	private async runRefresh(): Promise<void> {
		const provider = this.options.provider;
		if (!provider) return;
		this.requestId += 1;
		const requestId = this.requestId;
		this.abort?.abort();
		const controller = new AbortController();
		this.abort = controller;

		const line = `/${this.query}`;
		let suggestions: AutocompleteSuggestions | null = null;
		try {
			suggestions = await provider.getSuggestions([line], 0, line.length, { signal: controller.signal });
		} catch {
			if (requestId !== this.requestId) return;
			suggestions = null;
		}
		// An older request that ignored its abort must not replace newer results.
		if (requestId !== this.requestId || controller.signal.aborted) return;

		const items = suggestions?.items ?? [];
		const suggestedValues = new Set(["new", "model", "resume", "sessions", "settings"]);
		const orderedItems = [
			...(["new", "model", "resume", "settings"]
				.map((value) => items.find((item) => item.value === value))
				.filter((item): item is (typeof items)[number] => item !== undefined)),
			...items.filter((item) => !suggestedValues.has(item.value)),
		];
		this.itemsByValue = new Map(
			orderedItems.map((item) => [
				item.value,
				{ value: item.value, label: item.label, awaitsArguments: item.awaitsArguments === true },
			]),
		);
		const previousSelection = this.list?.getSelectedItem()?.value;
		this.list = new SelectList(
			orderedItems.map((item) => ({
				...item,
				label: this.options.flat ? item.label : `/${item.value}`,
			})),
			this.options.maxVisible ?? 10,
			this.options.selectListTheme,
			PALETTE_SELECT_LIST_LAYOUT,
		);
		this.list.onSelectionChange = (item) => this.options.onSelectionChange?.(item.value);
		const preservedIndex = previousSelection ? orderedItems.findIndex((item) => item.value === previousSelection) : -1;
		this.list.setSelectedIndex(preservedIndex < 0 ? 0 : preservedIndex);
		const selected = this.list.getSelectedItem();
		if (selected) this.options.onSelectionChange?.(selected.value);
		this.options.onChanged?.();
	}
}
