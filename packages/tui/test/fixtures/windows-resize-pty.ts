import { Text } from "../../src/components/text.ts";
import { ProcessTerminal } from "../../src/terminal.ts";
import { TuiMainScreen } from "../../src/tui-main-screen.ts";

const lineCount = Number(process.argv[2] ?? "30");
const mode = process.argv[3] ?? "native";

const isNativeWin32 = process.platform === "win32";
if (mode === "simulate-win32" && !isNativeWin32) {
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
}

const terminal = new ProcessTerminal();
const tui = new TuiMainScreen(terminal);
const transcript = Array.from(
	{ length: lineCount },
	(_, index) => `msg-${String(index).padStart(2, "0")} alpha beta gamma delta epsilon zeta`,
).join("\n");
tui.addChild(new Text(transcript, 0, 0));

let stopping = false;
const shutdown = () => {
	if (stopping) return;
	stopping = true;
	tui.stop();
	process.exit(0);
};

tui.addInputListener((data) => {
	if (data === "q" || data === "\x03") {
		shutdown();
		return { consume: true };
	}
	return undefined;
});

if (!isNativeWin32) {
	process.on("SIGUSR1", shutdown);
}

tui.start();
tui.renderNow();
const keepalive = setInterval(() => {}, 30_000);
process.once("exit", () => clearInterval(keepalive));
