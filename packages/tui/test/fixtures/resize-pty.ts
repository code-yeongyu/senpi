import { ProcessTerminal } from "../../src/terminal.ts";
import { TuiMainScreen } from "../../src/tui-main-screen.ts";

const lineCount = Number(process.argv[2] ?? "20");
const forceWin32 = process.argv[3] === "win32";

if (forceWin32) {
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
}

const lines = Array.from({ length: lineCount }, (_, index) => `transcript line ${index}`);
const terminal = new ProcessTerminal();
const tui = new TuiMainScreen(terminal);
tui.addChild({
	render: () => lines,
	invalidate: () => {},
});

process.on("SIGUSR1", () => {
	tui.stop();
	process.exit(0);
});

tui.start();
tui.renderNow();
const keepalive = setInterval(() => {}, 30_000);
process.once("exit", () => clearInterval(keepalive));
