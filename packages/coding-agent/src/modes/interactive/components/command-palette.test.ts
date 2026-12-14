import {
	type Component,
	CombinedAutocompleteProvider,
	setKeybindings,
	TuiMainScreen,
	type OverlayHandle,
} from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { defaultEditorTheme, defaultSelectListTheme } from "../../../../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../../../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../../../core/keybindings.ts";
import { ComposerContainer } from "../chat-viewport.ts";
import { CommandPalette } from "./command-palette.ts";
import { CustomEditor } from "./custom-editor.ts";

const COMMANDS = [
	{ name: "new", description: "Start a new session" },
	{ name: "model", description: "Select a model" },
	{ name: "resume", description: "Resume session" },
	{ name: "settings", description: "Open settings" },
	{ name: "compact", description: "Compact session" },
	{ name: "skill:build", description: "Build the project" },
];

const SEARCH_DIM = (text: string) => `\x1b[2m${text}\x1b[22m`;

function plain(text: string): string {
	return text.replace(/\x1b\[[\d;]*m/gu, "");
}

function visibleLength(text: string): number {
	return [...plain(text)].length;
}

class BackgroundRow implements Component {
	render(): string[] {
		return ["background row", "\x1b[31mcolored row\x1b[0m tail", "\x1b[97mbright white\x1b[39m"];
	}

	invalidate(): void {}
}

class CapturingTerminal extends VirtualTerminal {
	output = "";

	override write(data: string): void {
		this.output += data;
		super.write(data);
	}
}

interface PaletteHost {
	editor: CustomEditor;
	tui: TuiMainScreen;
	terminal: CapturingTerminal;
	container: ComposerContainer;
	palette(): CommandPalette | undefined;
	handle(): OverlayHandle | undefined;
	open(): void;
	close(): void;
	submitted: string[];
	staged: string[];
}

function createHost(
	options: {
		commands?: readonly { name: string; description?: string }[];
		draft?: string;
		hardwareCursor?: boolean;
	} = {},
): PaletteHost {
	const keybindings = new KeybindingsManager();
	setKeybindings(keybindings);
	const terminal = new CapturingTerminal(80, 24);
	const hardwareCursor = options.hardwareCursor ?? false;
	const tui = new TuiMainScreen(terminal, { showHardwareCursor: hardwareCursor });
	const editor = new CustomEditor(tui, defaultEditorTheme, keybindings);
	const rail = editor as { rail?: boolean; minRows?: number };
	rail.rail = true;
	rail.minRows = 1;
	if (options.draft !== undefined) editor.setText(options.draft);
	const container = new ComposerContainer();
	container.addChild(editor);
	tui.addChild(new BackgroundRow());
	tui.addChild(container);
	tui.setFocus(editor);

	const submitted: string[] = [];
	const staged: string[] = [];
	editor.onSubmit = (text) => submitted.push(text);

	let palette: CommandPalette | undefined;
	let handle: OverlayHandle | undefined;
	let previousVisibility = container.visible;

	const close = (): void => {
		handle?.hide();
		container.visible = previousVisibility;
		palette = undefined;
		handle = undefined;
		tui.setShowHardwareCursor(hardwareCursor);
		tui.invalidate();
		tui.requestRender();
	};

	const open = (): void => {
		if (handle) {
			close();
			return;
		}
		previousVisibility = container.visible;
		container.visible = false;
		tui.setShowHardwareCursor(false);
		const next = new CommandPalette({
			mode: "palette",
			selectListTheme: defaultSelectListTheme,
			searchTextStyle: SEARCH_DIM,
			provider: new CombinedAutocompleteProvider([...(options.commands ?? COMMANDS)].map((command) => ({
				name: command.name,
				description: command.description,
			})), "/tmp"),
			executeCommand: (value) => {
				close();
				editor.onSubmit?.(`/${value}`);
			},
			stageCommand: (value) => {
				close();
				editor.setText(`/${value} `);
				tui.setFocus(editor);
			},
			close: () => {
				close();
				tui.setFocus(editor);
			},
			onChanged: () => tui.requestRender(),
		});
		palette = next;
		handle = tui.showOverlay(next, { width: "42%", maxHeight: 18, anchor: "center", scrim: true });
		tui.requestRender();
	};

	editor.onAction("app.commandPalette.show", open);

	return {
		editor,
		tui,
		terminal,
		container,
		palette: () => palette,
		handle: () => handle,
		open,
		close,
		submitted,
		staged,
	};
}

async function flush(tui: TuiMainScreen, terminal: VirtualTerminal): Promise<void> {
	tui.requestRender(true);
	await new Promise<void>((resolve) => process.nextTick(resolve));
	await terminal.waitForRender();
}

afterEach(() => {
	setKeybindings(new KeybindingsManager());
});

describe("Ctrl+P palette search row", () => {
	it("dims the placeholder and the typed query and blinks its own block caret", async () => {
		const palette = new CommandPalette({
			mode: "palette",
			selectListTheme: defaultSelectListTheme,
			provider: new CombinedAutocompleteProvider([...COMMANDS], "/tmp"),
		});
		await palette.waitForRefresh();

		const emptySearch = palette.render(40)[2]!;
		expect(emptySearch).toContain("\x1b[2mSearch\x1b[22m");
		expect(emptySearch).toContain("█");

		palette.handleInput("mo");
		await palette.waitForRefresh();
		const typedSearch = palette.render(40)[2]!;
		expect(typedSearch).toContain("\x1b[2mSearch\x1b[22m");
		expect(typedSearch).toContain("\x1b[2mmo\x1b[22m");
		expect(typedSearch).toContain("█");
		expect(typedSearch.indexOf("mo")).toBeGreaterThan(typedSearch.indexOf("Search"));

		palette.setCursorVisible(false);
		expect(palette.render(40)[2]!).not.toContain("█");
		palette.setCursorVisible(true);
		expect(palette.render(40)[2]!).toContain("█");
	});
});

describe("Ctrl+P palette header row", () => {
	it("draws a single left border and keeps Commands and esc", async () => {
		const palette = new CommandPalette({
			mode: "palette",
			selectListTheme: defaultSelectListTheme,
			provider: new CombinedAutocompleteProvider([...COMMANDS], "/tmp"),
		});
		await palette.waitForRefresh();

		const header = palette.render(40)[1]!;
		const text = plain(header);
		expect(header).not.toContain("│ │");
		expect(text).toContain("Commands");
		expect(text).toContain("esc");
		expect(text.match(/│/gu) ?? []).toHaveLength(2);
		expect(text.startsWith("│ ")).toBe(true);
		expect(text.endsWith(" │")).toBe(true);
	});
});

describe("Ctrl+P palette selection row", () => {
	it("paints the full content width cyan and keeps text and description readable", async () => {
		const palette = new CommandPalette({
			mode: "palette",
			selectListTheme: defaultSelectListTheme,
			provider: new CombinedAutocompleteProvider([...COMMANDS], "/tmp"),
		});
		await palette.waitForRefresh();

		const lines = palette.render(40);
		const selected = lines.find((line) => line.includes("❯"))!;
		const highlight = selected.match(/\x1b\[46m\x1b\[30m([^\x1b]*)\x1b\[0m/u)?.[1] ?? "";

		expect(highlight).toContain("/new");
		expect(highlight).toContain("Start a new");
		expect(highlight).toContain("⌘N");
		expect(visibleLength(highlight)).toBe(36);
		expect(selected.endsWith("│")).toBe(true);
		expect(visibleLength(selected)).toBe(40);
	});

	it("paints the whole padded row with selectedRowStyle and keeps it out of the dim state", async () => {
		const THEME_ROW = (text: string) => `\x1b[48;5;80m\x1b[38;5;16m${text}\x1b[49m\x1b[39m`;
		const palette = new CommandPalette({
			mode: "palette",
			selectListTheme: defaultSelectListTheme,
			selectedRowStyle: THEME_ROW,
			provider: new CombinedAutocompleteProvider([...COMMANDS], "/tmp"),
		});
		await palette.waitForRefresh();

		const lines = palette.render(40);
		const selected = lines.find((line) => line.includes("❯"))!;
		const painted = selected.match(/\x1b\[22m\x1b\[48;5;80m\x1b\[38;5;16m([^\x1b]*)/u)?.[1] ?? "";

		expect(painted).toContain("/new");
		expect(painted).toContain("Start a new");
		expect(painted).toContain("⌘N");
		expect(visibleLength(painted)).toBe(36);
		expect(painted.trimEnd().endsWith("⌘N")).toBe(true);
		expect(selected).not.toContain("\x1b[46m");
		expect(selected).not.toContain("\x1b[38;5;240m");
		expect(selected).not.toContain("\x1b[2m\x1b[38;5;240m");
		expect(selected.endsWith("│")).toBe(true);
		expect(visibleLength(selected)).toBe(40);
	});
});

describe("Ctrl+P palette geometry and preserved behavior", () => {
	it("keeps the 42% centered overlay with descriptions, groups and scrolling", async () => {
		const commands = [
			...COMMANDS,
			...Array.from({ length: 14 }, (_, index) => ({ name: `extra-${index}`, description: `Extra command ${index}` })),
		];
		const host = createHost({ commands });
		host.tui.start();
		try {
			await flush(host.tui, host.terminal);
			host.open();
			await flush(host.tui, host.terminal);
			expect(host.handle()!.getBounds()!.width).toBe(Math.floor(80 * 0.42));

			const palette = host.palette()!;
			await palette.waitForRefresh();
			const rendered = palette.render(Math.floor(80 * 0.42)).join("\n");
			expect(rendered).toContain("Commands");
			expect(rendered).toContain("Suggested");
			expect(rendered).toContain("Session");
			expect(rendered).toContain("Start a n");
			expect(rendered).toContain("⌘N");

			for (let index = 0; index < 12; index++) palette.handleInput("\x1b[B");
			const scrolled = palette.render(Math.floor(80 * 0.42)).join("\n");
			expect(scrolled).toContain("↑ More commands");
			expect(scrolled).toContain("↓ More commands");
		} finally {
			host.close();
			host.tui.stop();
		}
	});

	it("keeps the chosen command selected when a narrowing query refreshes the list", async () => {
		const host = createHost();
		host.open();
		const palette = host.palette()!;
		await palette.waitForRefresh();

		for (let index = 0; index < 4; index++) palette.handleInput("\x1b[B");
		const before = palette.render(40).find((line) => line.includes("❯"))!;
		expect(before).toContain("/compact");

		palette.handleInput("c");
		await palette.waitForRefresh();
		const after = palette.render(40).find((line) => line.includes("❯"))!;
		expect(after).toContain("/compact");
		host.close();
	});
});

describe("Ctrl+P palette scrim and composer lifecycle", () => {
	it("dims the screen behind the palette while the palette stays bright", async () => {
		const host = createHost();
		host.tui.start();
		try {
			host.open();
			await flush(host.tui, host.terminal);
			const output = host.terminal.output;
			expect(output).toContain("\x1b[2m\x1b[38;5;240mbackground row\x1b[22m\x1b[39m");
			expect(output).toContain("\x1b[2m\x1b[38;5;240mcolored row tail\x1b[22m\x1b[39m");
			expect(output).toContain("\x1b[2m\x1b[38;5;240mbright white\x1b[22m\x1b[39m");
			expect(output).not.toContain("\x1b[97m");
			expect(output).not.toMatch(/\x1b\[2mbackground row\x1b\[22m/u);
			expect(output).toContain("Commands");
			expect(output).not.toMatch(/\x1b\[2mCommands/u);
		} finally {
			host.close();
			host.tui.stop();
		}
	});

	it("hides the composer strip and caret while open and restores them exactly on Escape", async () => {
		const host = createHost({ draft: "unfinished thought", hardwareCursor: true });
		const before = host.container.render(80).join("\n");
		expect(before).toContain("▌");

		host.open();
		const palette = host.palette()!;
		await palette.waitForRefresh();
		expect(host.container.visible).toBe(false);
		expect(host.container.render(80)).toEqual([]);
		expect(host.tui.getShowHardwareCursor()).toBe(false);
		expect(host.tui.getFocusedComponent()).toBe(palette);

		palette.handleInput("mo");
		await palette.waitForRefresh();
		expect(host.editor.getText()).toBe("unfinished thought");
		expect(host.container.render(80)).toEqual([]);

		palette.handleInput("\x1b");
		await flush(host.tui, host.terminal);
		expect(host.container.visible).toBe(true);
		expect(host.container.render(80).join("\n")).toBe(before);
		expect(host.tui.getShowHardwareCursor()).toBe(true);
		expect(host.editor.getText()).toBe("unfinished thought");
		expect(host.tui.getFocusedComponent()).toBe(host.editor);
	});
});

describe("Ctrl+P palette secondary query", () => {
	it("opens at a namespace query and lists that namespace", async () => {
		const palette = new CommandPalette({
			mode: "palette",
			initialQuery: "skill:",
			selectListTheme: defaultSelectListTheme,
			provider: new CombinedAutocompleteProvider([...COMMANDS], "/tmp"),
		});
		expect(palette.getQuery()).toBe("skill:");
		await palette.waitForRefresh();
		expect(palette.getVisibleValues()).toContain("skill:build");
		expect(palette.render(40).join("\n")).toContain("/skill:build");
	});
});

describe("Ctrl+P palette nested command flow", () => {
	it("keeps a command that needs arguments in the same palette until Enter executes it", async () => {
		const executed: string[] = [];
		const palette = new CommandPalette({
			mode: "palette",
			selectListTheme: defaultSelectListTheme,
			provider: new CombinedAutocompleteProvider(
				[{ name: "search", description: "Search", argumentHint: "<query>" }],
				"/tmp",
			),
			executeCommand: (value) => executed.push(value),
		});
		await palette.waitForRefresh();

		palette.handleInput("\r");
		expect(executed).toEqual([]);
		expect(palette.getQuery()).toBe("search ");
		expect(palette.render(40).join("\n")).toContain("Type arguments");

		palette.handleInput("needle");
		expect(palette.getQuery()).toBe("search needle");
		palette.handleInput("\r");
		expect(executed).toEqual(["search needle"]);
	});
});
