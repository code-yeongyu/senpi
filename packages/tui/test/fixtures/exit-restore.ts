import assert from "node:assert/strict";
import { closeSync } from "node:fs";
import { ProcessTerminal } from "../../src/terminal.ts";
import { TuiAltScreen } from "../../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../../src/tui-main-screen.ts";

const [mode, action] = process.argv.slice(2);
const terminal = new ProcessTerminal({ onExternalStdoutWrite() {} });
const tui =
	mode === "regular"
		? new TuiMainScreen(terminal)
		: new TuiAltScreen(terminal, false, undefined, { mouse: action !== "minimal" });
if (action === "partial") {
	// Fullscreen owns the screen, but ProcessTerminal hasn't acquired stdin or pushed any protocols yet.
	terminal.start = () => process.exit(0);
}
if (tui instanceof TuiAltScreen && action === "replay") {
	tui.setLayoutRoot({ render: () => process.exit(0), invalidate() {} });
}

const wasRaw = process.stdin.isRaw;
tui.start();
if (action === "replay") {
	tui.stop();
	assert.fail("expected exit while rendering the transcript");
}
if (action === "restart") {
	tui.stop({ preserveScreen: true });
	tui.start();
}
if (process.stdin.isTTY) {
	assert.ok(process.stdin.isRaw);
	process.once("exit", () => assert.equal(process.stdin.isRaw, wasRaw));
}
tui.renderNow();
if (action === "drain") await terminal.drainInput(0);
if (action === "stop") tui.stop({ preserveScreen: true });
if (action === "interrupt") {
	tui.setTerminalColorSchemeNotifications(true);
	terminal.setProgress(true);
	terminal.write("\x1b[?2026h\x1b[?7l");
}
if (action === "mouse") {
	if (!process.stdout.isTTY) Object.defineProperty(process.stdout, "isTTY", { value: true });
	tui.acquireMouseCapture("exit fixture");
}
if (action === "failure") throw new Error("unexpected exit fixture failure");
if (action === "detach") {
	closeSync(process.stdout.fd);
	process.exit(37);
}
process.exit(0);
