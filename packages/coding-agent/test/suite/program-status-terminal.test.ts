// senpi#5323: interactive mode writes OSC 7501 program status to its own terminal, once per change.
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FRAME_END, LoggingVirtualTerminal, StaticComponent } from "../../../tui/test/mux-scrollback-harness.ts";
import { APP_COMMAND } from "../../src/config.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { AssistantMessageComponent } from "../../src/modes/interactive/components/assistant-message.ts";
import { UserMessageComponent } from "../../src/modes/interactive/components/user-message.ts";
import { createInteractiveTuiReference } from "../../src/modes/interactive/tui-renderer.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createFakeInteractiveMode } from "./helpers/ask-user-async-fake-mode.ts";

const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

function setStdoutTty(value: boolean): void {
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value });
}

function host() {
	const terminal = new LoggingVirtualTerminal(120, 36);
	const fake = createFakeInteractiveMode();
	const renderer = new TuiMainScreen(terminal);
	Object.assign(fake, { ui: renderer });
	return { ui: fake.createExtensionUIContext(), renderer, terminal, fake };
}

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});
afterEach(() => {
	if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
	else delete (process.stdout as { isTTY?: boolean }).isTTY;
});

describe("interactive program status (senpi#5323)", () => {
	it("writes each change once with the branded app, and a clear only after a report", () => {
		setStdoutTty(true);
		const { ui, terminal } = host();
		const write = vi.spyOn(terminal, "write");
		ui.setProgramStatus(undefined);
		ui.setProgramStatus({ state: "working" });
		ui.setProgramStatus({ state: "working" });
		ui.setProgramStatus({ state: "blocked", kind: "permission", message: "Allow bash?" });
		ui.setProgramStatus(undefined);
		ui.setProgramStatus(undefined);
		expect(write.mock.calls.map(([data]) => data)).toEqual([
			`\x1b]7501;state=working:app=${APP_COMMAND}\x1b\\`,
			`\x1b]7501;state=blocked:kind=permission:app=${APP_COMMAND}:msg=${Buffer.from("Allow bash?").toString("base64")}\x1b\\`,
			"\x1b]7501;state=clear\x1b\\",
		]);
	});

	it("writes nothing when stdout is not a terminal", () => {
		setStdoutTty(false);
		const { ui, renderer, terminal } = host();
		ui.setProgramStatus({ state: "working" });
		expect(terminal.getWrites()).toBe("");
		renderer.addChild(new UserMessageComponent("question"));
		renderer.renderNow();
		expect(terminal.getWrites()).not.toContain("\x1b]7501;");
		terminal.clearWrites();
		ui.setProgramStatus(undefined);
		expect(terminal.getWrites()).toBe("");
	});
});

// senpi#9046: a terminal discards working and blocked on OSC 133 A, even inside a synchronized update.
describe("program status across transcript prompts", () => {
	const start = "\x1b]133;A\x07";
	const working = `\x1b]7501;state=working:app=${APP_COMMAND}\x1b\\`;

	it("restores working after the last zone in a frame, not on ordinary diffs or repeated publishes", () => {
		setStdoutTty(true);
		const { ui, renderer, terminal } = host();
		ui.setProgramStatus({ state: "working" });
		terminal.clearWrites();
		renderer.addChild(new UserMessageComponent("question"));
		renderer.addChild(new AssistantMessageComponent(fauxAssistantMessage("answer")));
		renderer.renderNow();
		const frame = terminal.getWrites();
		expect(frame.split(start)).toHaveLength(3);
		expect(frame.split("\x1b]7501;")).toHaveLength(2);
		expect(frame.indexOf(working)).toBeGreaterThan(frame.lastIndexOf(start));
		expect(frame.indexOf(working)).toBeLessThan(frame.indexOf(FRAME_END));

		terminal.clearWrites();
		ui.setProgramStatus({ state: "working" });
		renderer.renderNow();
		expect(terminal.getWrites()).toBe("");
		const tail = new StaticComponent();
		tail.lines = ["streaming"];
		renderer.addChild(tail);
		renderer.renderNow();
		expect(terminal.getWrites()).toContain("streaming");
		expect(terminal.getWrites()).not.toContain("\x1b]7501;");
	});

	it("restores only the current session's sanitized block on a differential prompt", () => {
		setStdoutTty(true);
		const { ui, terminal, renderer } = host();
		ui.setProgramStatus({ state: "working" });
		ui.setProgramStatus({ state: "blocked", kind: "question", message: "Which\nfile?" });
		const other = host();
		other.ui.setProgramStatus({ state: "idle" });
		const message = new StaticComponent();
		message.lines = ["first"];
		renderer.addChild(message);
		renderer.renderNow();
		terminal.clearWrites();
		const prompt = "\x1b]133;A\x1b\\";
		message.lines = ["first", `${prompt}next`];
		renderer.renderNow();
		const frame = terminal.getWrites();
		const blocked = `\x1b]7501;state=blocked:kind=question:app=${APP_COMMAND}:msg=${Buffer.from("Which file?").toString("base64")}\x1b\\`;
		expect(frame).toContain(prompt);
		expect(frame.indexOf(blocked)).toBeGreaterThan(frame.indexOf(prompt));
		expect(frame.indexOf(blocked)).toBeLessThan(frame.indexOf(FRAME_END));
		expect(frame.split("\x1b]7501;")).toHaveLength(2);
	});

	it("does not replay a zone stripped in fullscreen, but restores one that reached the screen", () => {
		setStdoutTty(true);
		const { ui, terminal, renderer, fake } = host();
		const zone = new StaticComponent();
		zone.lines = [`${start}transcript`];
		renderer.addChild(zone);
		const session = Object.assign(fake, {
			renderer,
			fullscreenLayoutRoot: zone,
			options: { tuiMode: "regular" },
			themeController: { rebindTui: () => {} },
			extensionTerminalInputSubscriptions: new Set(),
		});
		const active = createInteractiveTuiReference(() => session.renderer);
		Object.assign(session, { ui: active });
		ui.setProgramStatus({ state: "working" });
		terminal.clearWrites();
		try {
			expect(Reflect.get(session, "switchTuiMode").call(session, "fullscreen", false)).toBe(true);
			active.renderNow();
			expect(terminal.getWrites()).toContain("transcript");
			expect(terminal.getWrites()).not.toContain(start);
			expect(terminal.getWrites()).not.toContain("\x1b]7501;");
			terminal.clearWrites();
			zone.lines = [`inline ${start}prompt`];
			active.renderNow();
			const frame = terminal.getWrites();
			expect(frame).toContain(start);
			expect(frame.split("\x1b]7501;")).toHaveLength(2);
			expect(frame.indexOf(working)).toBeGreaterThan(frame.indexOf(start));
			expect(frame.indexOf(working)).toBeLessThan(frame.indexOf(FRAME_END));
		} finally {
			active.stop({ preserveScreen: true });
		}
	});

	it.each(["idle", "done", "error", undefined] as const)("does not resurrect a transient report after %s", (state) => {
		setStdoutTty(true);
		const { ui, renderer, terminal } = host();
		ui.setProgramStatus({ state: "working" });
		ui.setProgramStatus(state ? { state } : undefined);
		terminal.clearWrites();
		renderer.addChild(new UserMessageComponent("next"));
		renderer.renderNow();
		expect(terminal.getWrites()).toContain(start);
		expect(terminal.getWrites()).not.toContain("\x1b]7501;");
	});
});
