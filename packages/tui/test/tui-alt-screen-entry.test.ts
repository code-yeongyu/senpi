import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { afterEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getCapabilities, resetCapabilitiesCache, setCapabilities } from "../src/terminal-image.ts";
import { CURSOR_MARKER } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { FrameTerminal } from "./frame-terminal.ts";

afterEach(() => resetCapabilitiesCache());

class EntryTerminal extends FrameTerminal {
	writes: string[] = [];
	starts = 0;
	rawInputRequests = 0;

	enableRawInput(): void {
		this.rawInputRequests++;
	}

	restoreOnExit(before: string, after: string): void {
		this.write(before + after);
	}

	override start(onInput: (data: string) => void, onResize: () => void): void {
		this.starts++;
		super.start(onInput, onResize);
	}

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}

	override hideCursor(): void {
		this.write("\x1b[?25l");
	}

	override showCursor(): void {
		this.write("\x1b[?25h");
	}
}

for (const hardware of [false, true]) {
	it(`presents the fullscreen switch, cells and ${hardware ? "visible" : "hidden"} cursor together on start and restart`, async () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const terminal = new EntryTerminal(24, 4);
		terminal.write("shell sentinel");
		const tui = new TuiAltScreen(terminal, hardware, undefined, { mouse: hardware });
		tui.setLayoutRoot({ render: (width) => [`width ${width}`, `> ${CURSOR_MARKER}edit`], invalidate() {} });
		for (const width of [24, 32]) {
			terminal.resize(width, 4);
			terminal.writes = [];
			try {
				await terminal.frame(() => tui.start());
				tui.renderNow();
				const frame = terminal.writes[0] ?? "";
				assert.ok(frame.startsWith("\x1b[?2026h\x1b[?1049h\x1b[?7l"), JSON.stringify(frame));
				assert.equal(frame.includes("\x1b[?1006h"), hardware);
				assert.ok(frame.indexOf("\x1b[2J") < frame.indexOf(`width ${width}`));
				assert.ok(frame.endsWith(`\x1b[2;3H\x1b[?25${hardware ? "h" : "l"}\x1b[?2026l`));
				const output = terminal.writes.join("");
				for (const control of ["?2026h", "?1049h", "2J", "?25", "?2026l"]) {
					assert.equal(output.split(`\x1b[${control}`).length - 1, 1, control);
				}
				assert.deepEqual(await terminal.flushAndGetViewport(), [`width ${width}`, "> edit", "", ""]);
				assert.deepEqual(terminal.getCursorPosition(), { x: 2, y: 1 });
			} finally {
				tui.stop({ preserveScreen: true });
			}
			assert.deepEqual(await terminal.flushAndGetViewport(), ["shell sentinel", "", "", ""]);
		}
	});
}

it("leaves the shell untouched if the first layout fails, then retries cleanly", async () => {
	setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
	const terminal = new EntryTerminal(24, 4);
	const tui = new TuiAltScreen(terminal);
	const exitListeners = process.listenerCount("exit");
	const error = new Error("first layout failed");
	tui.setLayoutRoot({
		invalidate() {},
		render() {
			throw error;
		},
	});
	try {
		assert.throws(
			() => tui.start(),
			(caught) => caught === error,
		);
		assert.equal(terminal.starts, 0);
		assert.equal(terminal.rawInputRequests, 0);
		assert.equal(process.listenerCount("exit"), exitListeners);
		assert.deepEqual(terminal.writes, []);
		assert.equal(getCapabilities().images, "iterm2");
		tui.setLayoutRoot({ render: () => ["retry"], invalidate() {} });
		await terminal.frame(() => tui.start());
		assert.equal(terminal.getViewport()[0], "retry");
		assert.equal(getCapabilities().images, null);
	} finally {
		tui.stop({ preserveScreen: true });
	}
	assert.equal(getCapabilities().images, "iterm2");
});

it("picks up components mounted just after start without clearing the first frame again", async () => {
	const terminal = new EntryTerminal(24, 4);
	const tui = new TuiAltScreen(terminal);
	tui.addChild({ render: () => ["first"], invalidate() {} });
	try {
		tui.start();
		await terminal.frame(() => tui.addChild({ render: () => ["second"], invalidate() {} }));
		assert.deepEqual(terminal.getViewport(), ["first", "second", "", ""]);
		assert.equal(terminal.writes.join("").split("\x1b[2J").length - 1, 1);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

it("keeps regular startup on the shell screen with its cursor hidden", async () => {
	const terminal = new EntryTerminal(24, 4);
	const tui = new TuiMainScreen(terminal, false);
	tui.addChild({ render: () => ["regular"], invalidate() {} });
	try {
		await terminal.frame(() => tui.start());
		assert.equal(terminal.getViewport()[0], "regular");
		assert.ok(terminal.writes.includes("\x1b[?25l"));
		assert.ok(!terminal.writes.join("").includes("\x1b[?1049h"));
	} finally {
		tui.stop();
	}
});

it("accepts raw input at first paint and restores the shell's mode on every stop", () => {
	const fixture = fileURLToPath(new URL("./fixtures/fullscreen-input.ts", import.meta.url));
	const child = spawnSync(process.execPath, [fixture], { encoding: "utf8", timeout: 10_000 });
	assert.equal(child.status, 0, child.stderr);
});
