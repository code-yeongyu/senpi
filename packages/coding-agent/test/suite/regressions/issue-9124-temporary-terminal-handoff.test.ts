import { tmpdir } from "node:os";
import type { TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoggingVirtualTerminal, StaticComponent } from "../../../../tui/test/mux-scrollback-harness.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import type { FullscreenExitOutput, TuiMode } from "../../../src/core/settings-manager.ts";
import { ExtensionEditorComponent } from "../../../src/modes/interactive/components/extension-editor.ts";
import * as external from "../../../src/modes/interactive/external-editor.ts";
import {
	createInteractiveTui,
	createInteractiveTuiReference,
	InteractiveMode,
} from "../../../src/modes/interactive/interactive-mode.ts";
import * as stderr from "../../../src/modes/interactive/interactive-stderr-guard.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";

interface HandoffHost {
	renderer: ReturnType<typeof createInteractiveTui>;
	ui: TUI;
	withTerminalHandedOver<T>(work: () => Promise<T>): Promise<T>;
	handleCtrlZ(): void;
	stopInteractiveTui(policy: FullscreenExitOutput): void;
}

const paths = ["editor", "extension", "suspend"] as const;
const transcript = ["one", "two", "three", "four", "five"];

function start(tuiMode: TuiMode) {
	const terminal = new LoggingVirtualTerminal(40, 3);
	terminal.write("shell\r\n");
	const renderer = createInteractiveTui({ tuiMode, terminal, showHardwareCursor: false, logDirectory: tmpdir() });
	const content = new StaticComponent();
	content.lines = transcript;
	renderer.addChild(content);
	const host: HandoffHost = Object.assign(Object.create(InteractiveMode.prototype), {
		renderer,
		options: { tuiMode },
	});
	host.ui = createInteractiveTuiReference(() => host.renderer);
	host.ui.start();
	host.ui.renderNow();
	terminal.clearWrites();
	return { host, terminal };
}

async function handoff(host: HandoffHost, path: (typeof paths)[number], inspect: () => Promise<void>) {
	if (path === "editor") return host.withTerminalHandedOver(inspect);
	if (path === "extension") {
		initTheme("dark");
		const editor = new ExtensionEditorComponent(host.ui, new KeybindingsManager(), "Edit", "draft", vi.fn(), vi.fn());
		const launch = vi.spyOn(external, "editInExternalEditor").mockImplementation(async ({ content }) => {
			await inspect();
			return { status: "complete", content };
		});
		try {
			await editor["handleOpenExternalEditor"]();
			expect(launch).toHaveBeenCalledOnce();
		} finally {
			launch.mockRestore();
			editor.dispose();
		}
		return;
	}

	const kill = vi.spyOn(process, "kill").mockReturnValue(true);
	const previous = process.rawListeners("SIGCONT");
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	try {
		Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
		host.handleCtrlZ();
		expect(kill).toHaveBeenCalledWith(0, "SIGTSTP");
		await inspect();
	} finally {
		if (platform) Object.defineProperty(process, "platform", platform);
		kill.mockRestore();
		const resume = process.rawListeners("SIGCONT").find((handler) => !previous.includes(handler));
		resume?.call(process, "SIGCONT");
	}
}

beforeEach(() => {
	vi.spyOn(stderr, "takeOverInteractiveStderr").mockImplementation(() => {});
	vi.spyOn(stderr, "restoreInteractiveStderr").mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
});

describe.each(paths)("%s terminal handoff", (path) => {
	it.each(["resume-hint", "transcript"] as const)("leaves history to the final %s exit", async (policy) => {
		const { host, terminal } = start("fullscreen");
		const inspect = async () => {
			await terminal.flush();
			expect(terminal.getScrollBuffer()).toEqual(["shell", "", ""]);
		};
		try {
			for (let cycle = 0; cycle < 2; cycle++) {
				if (path === "suspend" || cycle === 0) await handoff(host, path, inspect);
				else {
					const failure = new Error("editor failed");
					await expect(
						handoff(host, path, async () => {
							await inspect();
							throw failure;
						}),
					).rejects.toBe(failure);
				}
				host.ui.renderNow();
				expect(await terminal.flushAndGetViewport()).toEqual(transcript.slice(-3));
			}
		} finally {
			host.stopInteractiveTui(policy);
		}
		await terminal.flush();
		expect(terminal.getScrollBuffer().map((line) => line.trimEnd())).toEqual(
			policy === "transcript" ? ["shell", ...transcript, ""] : ["shell", "", ""],
		);
	});

	it("moves below the regular-mode transcript before yielding the terminal", async () => {
		const { host, terminal } = start("regular");
		const inspect = async () => {
			await terminal.flush();
			expect(terminal.getScrollBuffer().map((line) => line.trimEnd())).toEqual(["shell", ...transcript, ""]);
			expect(terminal.getCursorPosition()).toEqual({ x: 0, y: 2 });
			expect(terminal.getWrites()).not.toContain("\x1b[?1049l");
		};
		try {
			await handoff(host, path, inspect);
			host.ui.renderNow();
			expect(await terminal.flushAndGetViewport()).toEqual(transcript.slice(-3));
		} finally {
			host.stopInteractiveTui("transcript");
		}
	});
});
