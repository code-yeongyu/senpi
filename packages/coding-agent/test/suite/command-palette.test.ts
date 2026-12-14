import {
	type AutocompleteProvider,
	type AutocompleteSuggestions,
	CombinedAutocompleteProvider,
	setKeybindings,
	TuiMainScreen,
	type OverlayHandle,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { defaultEditorTheme, defaultSelectListTheme } from "../../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { ComposerContainer } from "../../src/modes/interactive/chat-viewport.ts";
import { CommandPalette } from "../../src/modes/interactive/components/command-palette.ts";
import { CustomEditor } from "../../src/modes/interactive/components/custom-editor.ts";

const COMMANDS = [
	{ name: "new", description: "Start a new session" },
	{ name: "model", description: "Select a model" },
	{ name: "resume", description: "Resume session" },
	{ name: "settings", description: "Open settings" },
	{ name: "compact", description: "Compact session" },
	{ name: "skill:build", description: "Build the project", argumentHint: "<target>" },
];

describe("CommandPalette slash presentation", () => {
 it("matches the painted editor rail's bounds and hit-tests only the command interior", () => {
		const tui = new TuiMainScreen(new VirtualTerminal(88, 24));
		const editor = new CustomEditor(tui, defaultEditorTheme, new KeybindingsManager());
		editor.rail = true;
		editor.railBackground = "\x1b[48;5;236m";
		editor.railRightGap = 2;
		const rail = editor.render(88)[1]!;
		expect(visibleWidth(rail)).toBe(84);
		expect(rail.startsWith("  \x1b[48;5;236m")).toBe(true);
		expect(rail.endsWith("\x1b[49m")).toBe(true);
		expect(visibleWidth(rail.slice(0, rail.indexOf("\x1b[49m")))).toBe(84);

		let forwarded: { x: number; width: number } | undefined;
		const palette = new CommandPalette({
			mode: "slash",
			selectListTheme: defaultSelectListTheme,
			renderSlashMenu: (width) => {
				expect(width).toBe(78);
				return ["  model"];
			},
			slashInset: 2,
			// The app passes the composer's own right gutter: rail gap plus the editor's two
			// trailing page columns, so the drawer's border lands on the painted edge.
			slashRightGap: 2 + editor.railRightGap,
			handleSlashMenuMouse: (event) => {
				forwarded = { x: event.x, width: event.width };
				return { handled: true, focus: false };
			},
		});
		const rendered = palette.render(88).map((line) => line.replace(/\x1b\[[\d;:]*m/gu, ""));
		expect(rendered[0]).toHaveLength(88);
		expect(rendered[0]!.slice(2, 84)).toMatch(/^╭─+╮$/);
		palette.handleMouse({
			type: "press", button: "left", x: 4, y: 1, screenX: 4, screenY: 2,
			shift: false, alt: false, ctrl: false, width: 88, height: 24,
		});
		expect(forwarded).toEqual({ x: 0, width: 78 });
		palette.handleMouse({
			type: "press", button: "left", x: 3, y: 1, screenX: 3, screenY: 2,
			shift: false, alt: false, ctrl: false, width: 88, height: 24,
		});
		expect(forwarded).toEqual({ x: 0, width: 78 });
	});

	it("aligns the slash drawer with the composer edges and paints the selected row full width", () => {
		const palette = new CommandPalette({
			mode: "slash",
			selectListTheme: defaultSelectListTheme,
			renderSlashMenu: () => [
				"\x1b[46m→ New session\x1b[0m  Start a new session",
				"  Switch model  Select a model",
				"  (1/2)",
			],
			selectedRowStyle: (text) => `\x1b[48;5;80m${text}\x1b[49m`,
			slashInset: 0,
		});

		const out = palette.render(40);
		expect(out[0]).toMatch(/^╭─+╮$/);
		expect(out[1]).toContain("\x1b[48;5;80m");
		expect(out[1]).toContain("New session");
		expect(out[1]).not.toContain("→");
		expect(out[2]).toContain("Switch model");
		expect(out.join("\n")).not.toContain("(1/2)");
		expect(out.at(-1)).toMatch(/^╰─+╯$/);
		expect(out.every((line) => visibleWidth(line) === 40)).toBe(true);
	});
});

function settleProvider(base: AutocompleteProvider): AutocompleteProvider {
	return {
		async getSuggestions(lines, cursorLine, cursorCol, options) {
			return base.getSuggestions(lines, cursorLine, cursorCol, options);
		},
		applyCompletion: (lines, cursorLine, cursorCol, item, prefix) =>
			base.applyCompletion(lines, cursorLine, cursorCol, item, prefix),
	};
}

interface Host {
	editor: CustomEditor;
	tui: TuiMainScreen;
	palette(): CommandPalette | undefined;
	handle(): OverlayHandle | undefined;
	container: ComposerContainer;
	submitted: string[];
	staged: string[];
	close(): void;
}

/** Minimal host: the editor action shows the same single palette component the app uses. */
function openHost(options: {
		commands?: readonly { name: string; description?: string; argumentHint?: string }[];
	provider?: AutocompleteProvider;
	draft?: string;
	hardwareCursor?: boolean;
} = {}): Host {
	const keybindings = new KeybindingsManager();
	setKeybindings(keybindings);
	const terminal = new VirtualTerminal(80, 24);
	const tui = new TuiMainScreen(terminal, { showHardwareCursor: options.hardwareCursor ?? false });
	const editor = new CustomEditor(tui, defaultEditorTheme, keybindings);
	const editorContainer = new ComposerContainer();
	const submitted: string[] = [];
	const staged: string[] = [];
	editor.onSubmit = (text) => submitted.push(text);
	if (options.draft !== undefined) editor.setText(options.draft);
	editorContainer.addChild(editor);
	tui.addChild(editorContainer);
	tui.setFocus(editor);

	let palette: CommandPalette | undefined;
	let handle: OverlayHandle | undefined;
	const hardwareCursor = options.hardwareCursor ?? false;
	let previousVisibility = true;
	const close = () => {
		handle?.hide();
		editorContainer.visible = previousVisibility;
		palette = undefined;
		handle = undefined;
		tui.setShowHardwareCursor(hardwareCursor);
	};

	const provider =
		options.provider ?? settleProvider(new CombinedAutocompleteProvider([...(options.commands ?? COMMANDS)], "/tmp"));

	editor.onAction("app.commandPalette.show", () => {
		if (handle) {
			close();
			return;
		}
		previousVisibility = editorContainer.visible;
		editorContainer.visible = false;
		const next = new CommandPalette({
			mode: "palette",
			selectListTheme: defaultSelectListTheme,
			provider,
			executeCommand: (value) => {
				close();
				editor.onSubmit?.(`/${value}`);
			},
			stageCommand: (value) => {
				const stagedValue = value;
				close();
				editor.setText(`/${stagedValue} `);
				tui.setFocus(editor);
				staged.push(stagedValue);
			},
			close: () => {
				close();
				tui.setFocus(editor);
			},
		});
		palette = next;
		handle = tui.showOverlay(next, { width: "42%", maxHeight: 18, anchor: "center" });
	});

	return {
		editor,
		tui,
		palette: () => palette,
		handle: () => handle,
		submitted,
		staged,
		close,
		container: editorContainer,
	};
}

afterEach(() => {
	setKeybindings(new KeybindingsManager());
});

describe("Command palette presentation", () => {
	it("renders grouped titles and detailed descriptions in the narrow palette", async () => {
		const host = openHost();
		host.editor.handleInput("\x10");
		const palette = host.palette()!;
		await palette.waitForRefresh();
		const output = palette.render(36).join("\n");
		expect(output).toContain("Commands");
		expect(output.replace(/\x1b\[[\d;]*m/gu, "")).toContain("█Search");
		expect(output).toContain("Suggested");
		expect(output).toContain("/new");
		expect(output).toContain("/model");
		expect(output.indexOf("/new")).toBeLessThan(output.indexOf("/model"));
		expect(output.indexOf("/model")).toBeLessThan(output.indexOf("/resume"));
		expect(output.indexOf("/resume")).toBeLessThan(output.indexOf("/settings"));
		expect(output).toContain("/compact");
		expect(output).toContain("Start a new");
		expect(output).toContain("Select a m");
		expect(output).toContain("esc");
		expect(output).toContain("Session");
		expect(output).not.toContain("Switch Model");
		expect(output).not.toContain("Switch Session");
		const searchLine = output.split("\n").find((line) => line.includes("Search"))!;
		expect(searchLine).toContain("\x1b[2mSearch\x1b[22m");
		expect(searchLine).toContain("█");
		const selectedLine = output.split("\n").find((line) => line.includes("❯"))!;
		expect(selectedLine).toContain("\x1b[46m\x1b[30m");
		expect(selectedLine).toContain("/new");
		expect(selectedLine).toContain("⌘N");
		expect(selectedLine).toMatch(/\x1b\[46m\x1b\[30m.*⌘N.*\x1b\[0m/u);
		expect(selectedLine.endsWith("│")).toBe(true);
		expect(selectedLine.replace(/\x1b\[[\d;]*m/gu, "")).toHaveLength(36);
		const highlight = selectedLine.match(/\x1b\[46m\x1b\[30m([^\x1b]*)\x1b\[0m/u)?.[1] ?? "";
		expect(highlight).toContain("/new");
		expect(highlight).toContain("⌘N");
		expect([...highlight].length).toBe(32);
		palette.setCursorVisible(false);
		expect(palette.render(36).join("\n")).not.toContain("█");
		palette.setCursorVisible(true);
		expect(palette.render(36).join("\n").replace(/\x1b\[[\d;]*m/gu, "")).toContain("█Search");
	});

	it("keeps selection and rendered order aligned while scrolling past the first window", async () => {
		const commands = [
			...COMMANDS,
			...Array.from({ length: 14 }, (_, index) => ({ name: `extra-${index}`, description: `Extra command ${index}` })),
		];
		const host = openHost({ commands });
		host.editor.handleInput("\x10");
		const palette = host.palette()!;
		await palette.waitForRefresh();
		let priorIndex = -1;
		const order = palette.getVisibleValues();
		let previousSelected: string | undefined;
		for (let i = 0; i < 12; i++) {
			const rendered = palette.render(36).join("\n");
			const selectedLine = rendered.split("\n").find((line) => line.includes("❯"));
			const selected = order.find((value) => selectedLine?.includes(`/${value}`));
			expect(rendered).toContain("❯");
			expect(selected).toBeDefined();
			expect(palette.getVisibleValues().indexOf(selected!)).toBeGreaterThan(priorIndex);
			if (previousSelected) expect(order.indexOf(selected!)).toBe(order.indexOf(previousSelected) + 1);
			previousSelected = selected;
			priorIndex = palette.getVisibleValues().indexOf(selected!);
			if (i < 11) palette.handleInput("\x1b[B");
		}
		expect(priorIndex).toBeGreaterThan(8);
		expect(palette.render(36).join("\n")).toContain("↑ More commands");
		expect(palette.render(36).join("\n")).toContain("↓ More commands");
	});
});

describe("Command palette", () => {
	it("routes Ctrl+P to the palette and Alt+M to model cycling", () => {
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		const editor = new CustomEditor(new TuiMainScreen(new VirtualTerminal(80, 24)), defaultEditorTheme, keybindings);
		let paletteOpens = 0;
		let modelCycles = 0;
		editor.onAction("app.commandPalette.show", () => {
			paletteOpens += 1;
		});
		editor.onAction("app.model.cycleForward", () => {
			modelCycles += 1;
		});

		editor.handleInput("\x10"); // Ctrl+P
		editor.handleInput("\x1bm"); // Alt+M
		expect(paletteOpens).toBe(1);
		expect(modelCycles).toBe(1);
	});

	it("opens on Ctrl+P, filters, and Escape restores focus without touching the draft", async () => {
		const host = openHost({ draft: "unfinished thought" });
		expect(host.container.render(80).length).toBeGreaterThan(0);
		host.editor.handleInput("\x10");
		const palette = host.palette();
		expect(palette).toBeDefined();
		expect(host.container.children).toEqual([host.editor]);
		expect(host.container.visible).toBe(false);
		expect(host.container.render(80)).toEqual([]);
		await palette!.waitForRefresh();
		expect(host.tui.getFocusedComponent()).toBe(palette);
		expect(palette!.getVisibleValues()).toContain("model");
		const initialSearch = palette!.render(36).find((line) => line.includes("█"))!;
		expect(initialSearch.replace(/\x1b\[[\d;]*m/gu, "")).toContain("█Search");

		palette!.handleInput("mo");
		await palette!.waitForRefresh();
		expect(palette!.getVisibleValues()[0]).toBe("model");
		const typedSearch = palette!.render(36).find((line) => line.includes("█"))!;
		expect(typedSearch.indexOf("█")).toBeGreaterThan(initialSearch.indexOf("█"));
		expect(typedSearch.replace(/\x1b\[[\d;]*m/gu, "")).toContain("mo█");
		palette!.handleInput("\x7f");
		await palette!.waitForRefresh();
		expect(palette!.render(36).find((line) => line.includes("█"))?.replace(/\x1b\[[\d;]*m/gu, "")).toContain("m█");

		palette!.handleInput("\x1b");
		expect(host.handle()).toBeUndefined();
		expect(host.editor.getText()).toBe("unfinished thought");
		expect(host.container.children).toEqual([host.editor]);
		expect(host.container.visible).toBe(true);
		expect(host.container.render(80)).not.toEqual([]);
		expect(host.tui.getFocusedComponent()).toBe(host.editor);
	});

	it("preserves the existing cursor mode while the palette is open and after it closes", async () => {
		const host = openHost({ hardwareCursor: true });
		expect(host.tui.getShowHardwareCursor()).toBe(true);
		host.editor.handleInput("\x10");
		await host.palette()!.waitForRefresh();
		expect(host.tui.getShowHardwareCursor()).toBe(true);
		host.palette()!.handleInput("\x1b");
		expect(host.tui.getShowHardwareCursor()).toBe(true);
		expect(host.editor.cursorBlockVisible).toBeUndefined();
	});

	it("never lets a slash-drawer pointer press take focus from the composer", () => {
		const palette = new CommandPalette({
			mode: "slash",
			selectListTheme: defaultSelectListTheme,
			renderSlashMenu: () => ["model"],
			handleSlashMenuMouse: () => ({ handled: true, focus: true }),
		});
		const result = palette.handleMouse({
			type: "press",
			button: "left",
			x: 1,
			y: 0,
			screenX: 1,
			screenY: 1,
			shift: false,
			alt: false,
			ctrl: false,
			width: 20,
			height: 1,
		});
		expect(result?.handled).toBe(true);
		expect(result?.focus).toBe(false);
	});

	it("drops a stale async result that lands after a newer query", async () => {
		const calls: Array<{
			line: string;
			resolve: (value: AutocompleteSuggestions | null) => void;
		}> = [];
		const provider: AutocompleteProvider = {
			getSuggestions(lines) {
				return new Promise((resolve) => {
					calls.push({ line: lines[0] ?? "", resolve });
				});
			},
			applyCompletion: (lines) => ({ lines, cursorLine: 0, cursorCol: lines[0]?.length ?? 0 }),
		};
		const palette = new CommandPalette({
			mode: "palette",
			selectListTheme: defaultSelectListTheme,
			provider,
		});
		palette.handleInput("m");
		palette.handleInput("o");
		expect(calls.map((call) => call.line)).toEqual(["/", "/m", "/mo"]);

		// The newest request answers first, then the abandoned one arrives late.
		calls[2]!.resolve({ items: [], prefix: "/mo" });
		await palette.waitForRefresh();
		calls[1]!.resolve({ items: [{ value: "model", label: "model" }], prefix: "/m" });
		await palette.waitForRefresh();

		expect(palette.getQuery()).toBe("mo");
		expect(palette.getVisibleValues()).toEqual([]);
	});

	it("executes a no-argument command immediately and closes", async () => {
		const host = openHost();
		host.editor.handleInput("\x10");
		const palette = host.palette()!;
		await palette.waitForRefresh();
		palette.handleInput("new");
		await palette.waitForRefresh();
		palette.handleInput("\r");

		expect(host.submitted).toEqual(["/new"]);
		expect(host.handle()).toBeUndefined();
	});

	it("keeps a command that needs arguments in the palette", async () => {
		const host = openHost({ draft: "keep me" });
		host.editor.handleInput("\x10");
		const palette = host.palette()!;
		await palette.waitForRefresh();
		palette.handleInput("skill:build");
		await palette.waitForRefresh();
		palette.handleInput("\r");

		expect(host.staged).toEqual([]);
		expect(host.submitted).toEqual([]);
		expect(palette.getQuery()).toBe("skill:build ");
		expect(host.editor.getText()).toBe("keep me");
		expect(host.handle()).toBeDefined();
	});

	it("executes the command with typed arguments from the same palette", async () => {
		const host = openHost();
		host.editor.handleInput("\x10");
		const palette = host.palette()!;
		await palette.waitForRefresh();
		palette.handleInput("skill:build");
		await palette.waitForRefresh();
		palette.handleInput("\r");
		palette.handleInput("foo");
		palette.handleInput("\r");

		expect(host.submitted).toEqual(["/skill:build foo"]);
	});

	it("drills into a namespace instead of executing it", async () => {
		const provider = settleProvider(
			new CombinedAutocompleteProvider(
				[
					{ name: "skill:build", description: "Build the project" },
					{ name: "skill:deploy", description: "Deploy the project" },
				],
				"/tmp",
			),
		);
		const palette = new CommandPalette({
			mode: "palette",
			selectListTheme: defaultSelectListTheme,
			provider,
		});
		palette.handleInput("skill");
		await palette.waitForRefresh();
		expect(palette.getVisibleValues()).toEqual(["skill:"]);
		palette.handleInput("\r");
		await palette.waitForRefresh();
		expect(palette.getQuery()).toBe("skill:");
		expect([...palette.getVisibleValues()].sort()).toEqual(["skill:build", "skill:deploy"]);
	});
});
