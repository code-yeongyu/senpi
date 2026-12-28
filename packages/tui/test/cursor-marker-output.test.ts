import assert from "node:assert/strict";
import { it } from "node:test";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { CURSOR_MARKER } from "../src/tui.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class RecordingTerminal extends VirtualTerminal {
	output = "";

	override write(data: string): void {
		this.output += data;
		super.write(data);
	}
}

// #9127: cursor metadata must never be sent, even for rows that don't own the cursor.
for (const Screen of [TuiMainScreen, TuiAltScreen]) {
	it(`${Screen.name} keeps the first cursor on the lowest marked row and strips all other markers`, async () => {
		const terminal = new RecordingTerminal(40, 2);
		const tui = new Screen(terminal, true);
		const link = "\x1b]8;;https://example.org\x07label\x1b]8;;\x07";
		const prefix = "\x1b[31m界🙂\x1b[0m";
		const lines = [
			`history${CURSOR_MARKER}`,
			`${link}${CURSOR_MARKER}\x1b[7m!\x1b[27m`,
			`${prefix}${CURSOR_MARKER}\x1b[7mx\x1b[27m${CURSOR_MARKER}y${CURSOR_MARKER}`,
		];
		tui.addChild({ render: () => lines, invalidate() {} });
		tui.start();
		try {
			tui.renderNow();
			assert.ok(!terminal.output.includes(CURSOR_MARKER));
			assert.ok(terminal.output.includes(`${link}\x1b[7m!\x1b[27m`));
			assert.ok(terminal.output.includes(`${prefix}xy`));
			assert.deepEqual(await terminal.flushAndGetViewport(), ["label!", "界🙂xy"]);
			assert.deepEqual(terminal.getCursorPosition(), { x: 4, y: 1 });
		} finally {
			tui.stop();
		}
		await terminal.flush();
		assert.ok(!terminal.output.includes(CURSOR_MARKER));
		assert.equal(terminal.getScrollBuffer()[0], "history");
	});

	it(`${Screen.name} strips stale markers on differential and appended rows without removing a software cursor`, async () => {
		const terminal = new RecordingTerminal(40, 4);
		const tui = new Screen(terminal, false);
		const lines = ["steady", "before"];
		tui.addChild({ render: () => lines, invalidate() {} });
		tui.start();
		try {
			tui.renderNow();
			terminal.output = "";
			lines[1] = `new${CURSOR_MARKER}\x1b[7mx\x1b[27m${CURSOR_MARKER}`;
			tui.renderNow();
			assert.ok(!terminal.output.includes(CURSOR_MARKER));
			assert.ok(terminal.output.includes("new\x1b[7mx\x1b[27m"));
			assert.ok(!terminal.output.includes("steady"));

			terminal.output = "";
			lines.push(`tail${CURSOR_MARKER}z${CURSOR_MARKER}`);
			tui.renderNow();
			assert.ok(!terminal.output.includes(CURSOR_MARKER));
			assert.ok(terminal.output.includes("tailz"));
			assert.deepEqual(await terminal.flushAndGetViewport(), ["steady", "newx", "tailz", ""]);

			terminal.output = "";
			lines[2] = `tail${CURSOR_MARKER}z`;
			tui.renderNow();
			assert.equal(terminal.output, "", "removing only a stale marker must not repaint the row");
		} finally {
			tui.stop();
		}
	});
}

it("main screen strips offscreen markers even when no visible row requests a cursor", async () => {
	const terminal = new RecordingTerminal(40, 2);
	const tui = new TuiMainScreen(terminal, true);
	const prompt = "\x1b]133;A\x07";
	tui.addChild({ render: () => [`${prompt}old${CURSOR_MARKER}`, "first", "last"], invalidate() {} });
	tui.start();
	try {
		tui.renderNow();
		assert.ok(!terminal.output.includes(CURSOR_MARKER));
		assert.ok(terminal.output.includes(`${prompt}old`));
		assert.deepEqual(await terminal.flushAndGetViewport(), ["first", "last"]);
		assert.deepEqual(terminal.getScrollBuffer(), ["old", "first", "last"]);
	} finally {
		tui.stop();
	}
});
