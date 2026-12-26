import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { Container, type TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	countOccurrences,
	FRAME_BEGIN,
	FRAME_END,
	LoggingVirtualTerminal,
	SCREEN_CLEAR,
	StaticComponent,
} from "../../../../tui/test/mux-scrollback-harness.ts";
import interactiveShell from "../../../examples/extensions/interactive-shell.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { ExtensionEditorComponent } from "../../../src/modes/interactive/components/extension-editor.ts";
import * as external from "../../../src/modes/interactive/external-editor.ts";
import {
	createInteractiveTui,
	createInteractiveTuiReference,
	InteractiveMode,
} from "../../../src/modes/interactive/interactive-mode.ts";
import * as stderr from "../../../src/modes/interactive/interactive-stderr-guard.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createHarness } from "../harness.ts";

vi.mock("node:child_process", { spy: true });
afterEach(() => {
	vi.restoreAllMocks();
});

function suspend(host: InteractiveMode) {
	vi.spyOn(process, "kill").mockReturnValue(true);
	const previous = process.rawListeners("SIGCONT");
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	try {
		Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
		host["handleCtrlZ"]();
	} finally {
		if (platform) Object.defineProperty(process, "platform", platform);
		const resume = process.rawListeners("SIGCONT").find((handler) => !previous.includes(handler));
		resume?.call(process, "SIGCONT");
	}
}

async function extensionEditor(ui: TUI) {
	const editor = new ExtensionEditorComponent(ui, new KeybindingsManager(), "Edit", "draft", vi.fn(), vi.fn());
	vi.spyOn(external, "editInExternalEditor").mockResolvedValue({ status: "complete", content: "edited" });
	try {
		await editor["handleOpenExternalEditor"]();
	} finally {
		editor.dispose();
	}
}

async function shell(host: InteractiveMode) {
	const harness = await createHarness({ extensionFactories: [interactiveShell] });
	try {
		const runner = harness.getExtensionRunner();
		runner.setUIContext(host["createExtensionUIContext"](), "tui");
		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		vi.mocked(spawnSync).mockReturnValueOnce({ pid: 1, output: [], stdout: "", stderr: "", status: 0, signal: null });
		const result = await runner.emitUserBash({
			type: "user_bash",
			command: "i exit 0",
			excludeFromContext: false,
			cwd: harness.tempDir,
		});
		expect(result?.result?.exitCode).toBe(0);
	} finally {
		harness.cleanup();
	}
}

const handoffs = {
	editor: (host: InteractiveMode) => host["withTerminalHandedOver"](async () => undefined),
	extension: (_host: InteractiveMode, ui: TUI) => extensionEditor(ui),
	suspend,
	shell,
};

describe.each(Object.entries(handoffs))("%s resume", (_path, handoff) => {
	it.each(["fullscreen", "regular"] as const)("repaints %s once and accepts updates", async (tuiMode) => {
		vi.spyOn(stderr, "takeOverInteractiveStderr").mockImplementation(() => {});
		vi.spyOn(stderr, "restoreInteractiveStderr").mockImplementation(() => {});
		initTheme("dark");
		const terminal = new LoggingVirtualTerminal(40, 3);
		const renderer = createInteractiveTui({ tuiMode, terminal, showHardwareCursor: false, logDirectory: tmpdir() });
		const ui = createInteractiveTuiReference(() => renderer);
		const host: InteractiveMode = Object.assign(Object.create(InteractiveMode.prototype), {
			renderer,
			ui,
			options: { tuiMode },
			editorContainer: new Container(),
			editor: { getText: () => "", setText: vi.fn() },
		});
		const content = new StaticComponent();
		content.lines = ["draft"];
		ui.addChild(content);
		ui.addInputListener((data) => {
			content.lines = [`draft${data}`];
			ui.requestRender();
			return { consume: true };
		});
		ui.start();
		try {
			ui.renderNow();
			terminal.clearWrites();
			await handoff(host, ui);
			ui.renderNow();
			const wire = terminal.getWrites();
			expect(countOccurrences(wire, SCREEN_CLEAR)).toBe(1);
			if (tuiMode === "fullscreen") {
				const firstFrame = wire.split(`${FRAME_BEGIN}\x1b[?1049h`)[1]?.split(FRAME_END)[0];
				expect(firstFrame).toContain(SCREEN_CLEAR);
				expect(firstFrame).toContain("draft");
			}
			expect(await terminal.flushAndGetViewport()).toContain("draft");
			terminal.clearWrites();
			terminal.sendInput("!");
			ui.renderNow();
			expect(await terminal.flushAndGetViewport()).toContain("draft!");
			expect(terminal.getWrites()).not.toContain(SCREEN_CLEAR);
			ui.requestRender(true);
			ui.renderNow();
			expect(countOccurrences(terminal.getWrites(), SCREEN_CLEAR)).toBe(1);
		} finally {
			ui.stop();
		}
	});
});
