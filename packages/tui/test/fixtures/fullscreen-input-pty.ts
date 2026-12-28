import assert from "node:assert/strict";
import { readSync } from "node:fs";
import { ProcessTerminal } from "../../src/terminal.ts";
import { TuiAltScreen } from "../../src/tui-alt-screen.ts";

class FirstFrameTerminal extends ProcessTerminal {
	override write(data: string): void {
		super.write(data);
		if (!data.includes("\x1b[?1049h")) return;
		// Keep start() on this stack until the parent sends Ctrl+D through the PTY.
		const gate = Number(process.argv[2]);
		assert.equal(readSync(gate, Buffer.alloc(1), 0, 1, null), 1);
	}
}

const tui = new TuiAltScreen(new FirstFrameTerminal());
tui.addChild({ render: () => ["first prompt"], invalidate() {} });
process.exitCode = 1;
tui.addInputListener((key) => {
	assert.equal(key, "\x04");
	tui.stop({ preserveScreen: true });
	process.exit(0);
});
tui.start();
