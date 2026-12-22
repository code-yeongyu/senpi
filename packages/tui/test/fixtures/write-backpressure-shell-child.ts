import * as fs from "node:fs";
import { ProcessTerminal } from "../../src/terminal.ts";

const logPath = process.argv[2] ?? "";
const mode = process.argv[3] ?? "sigkill";

if (mode === "pipe-rows") {
	const terminal = new ProcessTerminal();
	for (let i = 1; i <= 5000; i++) {
		terminal.write(`row-${i}\n`);
	}
	process.exit(0);
}

const terminal = new ProcessTerminal();
terminal.start(
	() => {},
	() => {},
);
for (let i = 0; i < 40; i++) {
	terminal.write("A".repeat(4096));
	if (terminal.isWriteBackpressured()) break;
}
fs.appendFileSync(logPath, `BLOCKED=${terminal.isWriteBackpressured() ? 1 : 0} PID=${process.pid}\n`);
if (mode === "clean-blocked") {
	terminal.stop();
	process.exit(0);
}
const keepalive = setInterval(() => {}, 30_000);
process.once("exit", () => clearInterval(keepalive));
