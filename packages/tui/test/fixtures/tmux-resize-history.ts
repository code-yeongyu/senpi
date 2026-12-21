import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { Text } from "../../src/components/text.ts";
import { ProcessTerminal } from "../../src/terminal.ts";
import { TuiMainScreen } from "../../src/tui-main-screen.ts";

const [boundary, paragraph] = process.argv.slice(2);

class PaneTerminal extends ProcessTerminal {
	override write(data: string): void {
		if (this.columns === 15 && data.includes("\x1b[?2026h")) {
			// Measure tmux's native reflow before the TUI can replace any rows.
			const size = execFileSync("tmux", ["display-message", "-p", "#{history_size}"], { timeout: 5000 });
			writeFileSync(boundary, size);
		}
		super.write(data);
		// The server consumes this bell only after it has parsed the whole frame.
		if (data.includes("\x1b[?2026l")) super.write("\x07");
	}
}

const terminal = new PaneTerminal();
const ui = new TuiMainScreen(terminal);
for (let i = 0; i < 12; i++) ui.addChild(new Text(`HIST-${String(i).padStart(2, "0")}`, 0, 0));
ui.addChild(new Text(paragraph, 0, 0));
ui.addChild({ render: (width) => [`READY-${width}x${terminal.rows}`], invalidate() {} });
ui.addInputListener((data) => {
	if (data !== "a") return undefined;
	ui.addChild(new Text("APPENDED", 0, 0));
	ui.requestRender();
	return { consume: true };
});
terminal.write("SHELL-MARKER\r\n");
ui.start();
ui.renderNow();
