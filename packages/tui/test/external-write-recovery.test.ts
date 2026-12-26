import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { MouseRegion } from "../src/components/mouse-region.ts";
import { ProcessTerminal } from "../src/terminal.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import {
	FRAME_BEGIN,
	FRAME_END,
	SCREEN_CLEAR,
	SCROLLBACK_CLEAR,
	StaticComponent,
	withEnv,
} from "./mux-scrollback-harness.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function rows(...lines: string[]): StaticComponent {
	const component = new StaticComponent();
	component.lines = lines;
	return component;
}

class Terminal extends ProcessTerminal {
	override get columns(): number {
		return 20;
	}
	override get rows(): number {
		return 3;
	}
}

// Capture only the application bytes. Restore the test runner's stdout before awaiting xterm.
async function capture(
	t: TestContext,
	run: (ui: TuiMainScreen, terminal: Terminal, writes: string[]) => Promise<void>,
) {
	const terminal = new Terminal();
	const ui = new TuiMainScreen(terminal, { muxDetector: () => false });
	const writes: string[] = [];
	const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
	t.mock.method(process.stdin, "resume", () => process.stdin);
	t.mock.method(process.stdin, "pause", () => process.stdin);
	t.mock.method(process, "kill", () => true);
	for (const stream of [process.stdout, process.stderr]) {
		t.mock.method(stream, "write", (chunk: string | Uint8Array) => {
			writes.push(String(chunk));
			return true;
		});
	}
	const screen = new VirtualTerminal(terminal.columns, terminal.rows);
	try {
		await withEnv({ PI_TUI_KEYBOARD_PROTOCOL: "0", WT_SESSION: "test", TERMUX_VERSION: undefined }, async () => {
			ui.start();
			ui.acquireMouseCapture("question");
			await run(ui, terminal, writes);
			screen.write(writes.join(""));
		});
	} finally {
		ui.stop();
		t.mock.restoreAll();
		if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
		else Reflect.deleteProperty(process.stdout, "isTTY");
	}
	await screen.flush();
	return screen;
}

it("scrolls past a diagnostic inside the replacement frame and recalibrates clicks (#9126)", async (t) => {
	const screen = await capture(t, async (ui, terminal, writes) => {
		let clicks = 0;
		ui.addChild(rows("header"));
		ui.addChild(
			new MouseRegion(rows("option"), (event) => {
				if (event.type === "click") clicks++;
				return { handled: true };
			}),
		);
		const click = (row: number) => process.stdin.emit("data", `\x1b[<0;2;${row}M\x1b[<0;2;${row}m`);
		ui.renderNow(true);
		click(2);
		assert.equal(clicks, 1);
		process.stderr.write("\r\ndiagnostic");
		click(2);
		assert.equal(clicks, 1);
		const start = writes.length;
		ui.renderNow();
		const wire = writes.slice(start);
		assert.equal(wire.length, 2, JSON.stringify(wire));
		assert.ok(wire[0].startsWith(`${FRAME_BEGIN}\x1b[?7l\r\n`));
		assert.ok(wire[0].endsWith(FRAME_END));
		assert.ok(!wire[0].includes(SCREEN_CLEAR) && !wire[0].includes(SCROLLBACK_CLEAR));
		assert.equal(wire[1], "\x1b[?6n");
		click(3);
		assert.equal(clicks, 1);
		const position = terminal.queryCursorPosition();
		process.stdin.emit("data", "\x1b[?3;7R");
		await position;
		click(2);
		assert.equal(clicks, 1);
		click(3);
		assert.equal(clicks, 2);
	});
	assert.deepEqual(screen.getCursorPosition(), { x: 6, y: 2 });
	assert.deepEqual(screen.getViewport(), ["diagnostic", "header", "option"]);
	assert.deepEqual(screen.getScrollBuffer(), ["header", "option", "diagnostic", "header", "option"]);
});

for (const queued of [true, false]) {
	it(`preserves diagnostics when a held scrollback replay is ${queued ? "queued" : "still deferred"}`, async (t) => {
		const text = rows("before", "a", "b", "c");
		const screen = await capture(t, async (ui, _terminal, writes) => {
			ui.addChild(text);
			ui.renderNow();
			ui.setScrollbackReplayHold(true);
			text.lines = ["after", "x", "y", "z", "w"];
			ui.renderNow();
			if (queued) ui.catchUpScrollback();
			process.stdout.write("\r\ndiagnostic");
			const start = writes.length;
			ui.renderNow();
			ui.catchUpScrollback();
			ui.renderNow();
			assert.ok(!writes.slice(start).join("").includes(SCROLLBACK_CLEAR));
		});
		assert.deepEqual(screen.getScrollBuffer(), ["before", ...text.lines, "diagnostic", ...text.lines]);
	});
}
