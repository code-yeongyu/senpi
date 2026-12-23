import assert from "node:assert";
import { describe, it } from "node:test";
import type { Terminal as XtermTerminalType } from "@xterm/headless";
import { type Component, TuiAltScreen, TuiMainScreen } from "../src/index.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

// Contract: a window title set while the TUI runs reaches the terminal with the next render, inside that frame's
// synchronized update, or alone when the render writes no frame. A render writes only the latest title and never one the
// terminal already shows, the frame's other bytes stay as they were, and a stop writes a pending title at once.

type Mode = "regular" | "fullscreen";

const BSU = "\x1b[?2026h";
const ESU = "\x1b[?2026l";
const OSC0 = "\x1b]0;";
const osc0 = (title: string) => `${OSC0}${title}\x07`;

class TitleTerminal extends VirtualTerminal {
	readonly log: string[] = [];
	readonly titlesOutsideFrames: string[] = [];
	emulatorTitle = "";
	#onTitleAlone: ((title: string) => void) | undefined;

	constructor() {
		super(40, 8);
		const emulator: XtermTerminalType = Reflect.get(this, "xterm");
		emulator.onTitleChange((title) => {
			this.emulatorTitle = title;
		});
	}

	override write(data: string): void {
		this.log.push(data);
		super.write(data);
	}

	override setTitle(title: string): void {
		this.log.push(osc0(title));
		this.titlesOutsideFrames.push(title);
		super.setTitle(title);
		this.#onTitleAlone?.(title);
	}

	override showCursor(): void {
		this.log.push("\x1b[?25h");
		super.showCursor();
	}

	override hideCursor(): void {
		this.log.push("\x1b[?25l");
		super.hideCursor();
	}

	titleWrittenAlone(action: () => void): Promise<string> {
		return new Promise((resolve, reject) => {
			const deadline = setTimeout(() => {
				this.#onTitleAlone = undefined;
				reject(new Error("no title was written"));
			}, 2000);
			this.#onTitleAlone = (title) => {
				clearTimeout(deadline);
				this.#onTitleAlone = undefined;
				resolve(title);
			};
			action();
		});
	}
}

class Lines implements Component {
	lines: string[] = ["one"];
	render(): string[] {
		return [...this.lines];
	}
	invalidate(): void {}
}

function started(mode: Mode): { terminal: TitleTerminal; content: Lines; ui: TuiMainScreen | TuiAltScreen } {
	const terminal = new TitleTerminal();
	const ui =
		mode === "regular"
			? new TuiMainScreen(terminal, false)
			: new TuiAltScreen(terminal, false, undefined, { mouse: false });
	const content = new Lines();
	ui.addChild(content);
	ui.start();
	ui.renderNow();
	terminal.log.length = 0;
	return { terminal, content, ui };
}

function titlesIn(writes: readonly string[]): string[] {
	const text = writes.join("");
	const titles: string[] = [];
	for (let at = text.indexOf(OSC0); at !== -1; at = text.indexOf(OSC0, at + 1)) {
		titles.push(text.slice(at + OSC0.length, text.indexOf("\x07", at)));
	}
	return titles;
}

describe("the window title rides the frame", () => {
	for (const mode of ["regular", "fullscreen"] as const) {
		it(`${mode}: writes a title inside the next frame's synchronized update and leaves the frame's other bytes as they were`, async () => {
			const titled = started(mode);
			const plain = started(mode);

			titled.ui.setTitle("senpi - one");
			titled.content.lines = ["two"];
			plain.content.lines = ["two"];
			titled.ui.renderNow();
			plain.ui.renderNow();

			assert.deepStrictEqual(titled.terminal.titlesOutsideFrames, []);
			assert.strictEqual(titled.terminal.log.length, 1);
			const [frame = ""] = titled.terminal.log;
			assert.ok(frame.startsWith(BSU) && frame.endsWith(ESU), JSON.stringify(frame));
			assert.deepStrictEqual(titlesIn([frame]), ["senpi - one"]);
			assert.deepStrictEqual([frame.replace(osc0("senpi - one"), "")], plain.terminal.log);
			await titled.terminal.flush();
			assert.strictEqual(titled.terminal.emulatorTitle, "senpi - one");
			titled.ui.stop();
			plain.ui.stop();
		});

		it(`${mode}: writes only the latest title of a render and none the terminal already shows`, () => {
			const { terminal, content, ui } = started(mode);
			ui.setTitle("first");
			content.lines = ["two"];
			ui.renderNow();
			terminal.log.length = 0;

			ui.setTitle("second");
			ui.setTitle("third");
			content.lines = ["three"];
			ui.renderNow();
			ui.setTitle("third");
			content.lines = ["four"];
			ui.renderNow();
			ui.setTitle("fourth");
			ui.setTitle("third");
			content.lines = ["five"];
			ui.renderNow();

			assert.deepStrictEqual(titlesIn(terminal.log), ["third"]);
			assert.deepStrictEqual(terminal.titlesOutsideFrames, []);
			ui.stop();
		});

		it(`${mode}: writes a title alone with the render it requests when no frame is due`, async () => {
			const { terminal, ui } = started(mode);

			const written = await terminal.titleWrittenAlone(() => ui.setTitle("idle"));

			assert.strictEqual(written, "idle");
			assert.deepStrictEqual(terminal.log, [osc0("idle")]);
			ui.stop();
		});
	}

	it("writes a pending title first at stop, at once while stopped, and again after a restart", () => {
		const { terminal, content, ui } = started("regular");
		ui.setTitle("shown");
		content.lines = ["two"];
		ui.renderNow();
		ui.setTitle("pending");
		terminal.log.length = 0;

		ui.stop();
		assert.strictEqual(terminal.log[0], osc0("pending"));
		assert.deepStrictEqual(terminal.titlesOutsideFrames, ["pending"]);

		ui.setTitle("pending");
		assert.deepStrictEqual(terminal.titlesOutsideFrames, ["pending", "pending"]);

		ui.start();
		ui.renderNow();
		terminal.log.length = 0;
		ui.setTitle("pending");
		content.lines = ["three"];
		ui.renderNow();
		assert.deepStrictEqual(titlesIn(terminal.log), ["pending"]);
		assert.deepStrictEqual(terminal.titlesOutsideFrames, ["pending", "pending"]);
		ui.stop();
	});
});
