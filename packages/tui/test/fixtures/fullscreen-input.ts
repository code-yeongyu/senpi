import assert from "node:assert/strict";
import { ProcessTerminal } from "../../src/terminal.ts";
import { TuiAltScreen } from "../../src/tui-alt-screen.ts";

// A pipe has no line discipline. Track raw mode in this child without modifying the test runner's stdin.
let raw = false;
let detached = false;
Object.defineProperties(process.stdin, {
	isRaw: { get: () => raw },
	setRawMode: {
		value(mode: boolean) {
			if (detached) throw Object.assign(new Error("terminal detached"), { code: "EIO" });
			raw = mode;
			return process.stdin;
		},
	},
});

const entries: boolean[] = [];
class EntryTerminal extends ProcessTerminal {
	override write(data: string): void {
		if (data.includes("\x1b[?1049h")) entries.push(raw);
		super.write(data);
	}
}

const tui = new TuiAltScreen(new EntryTerminal());
// A dead terminal can't be restored. Its raw-mode snapshot must not prevent the next acquisition.
tui.start();
detached = true;
tui.stop({ preserveScreen: true });
detached = false;
for (const initial of [false, true]) {
	raw = initial;
	tui.start();
	tui.stop({ preserveScreen: true });
	assert.equal(raw, initial, "restore the raw mode inherited from the shell");
}
assert.deepEqual(entries, [true, true, true], "canonical mode consumes Ctrl+D as EOF at first paint");
