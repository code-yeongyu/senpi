import * as fs from "node:fs";
import { ProcessTerminal } from "../../src/terminal.ts";
import { TuiMainScreen } from "../../src/tui-main-screen.ts";

const scenario = process.argv[2] ?? "two-pty";
const ctrlFd = process.argv[3] ? Number(process.argv[3]) : undefined;
const writeCtrl = (line: string) => {
	if (ctrlFd !== undefined) fs.writeSync(ctrlFd, `${line}\n`);
};

if (scenario === "two-pty" || scenario === "no-ctty") {
	const terminal = new ProcessTerminal();
	const tui = new TuiMainScreen(terminal, { muxDetector: () => false });
	tui.addChild({
		render: () => [`MARKER_${scenario.toUpperCase()}`],
		invalidate: () => {},
	});
	tui.start();
	tui.renderNow();
	tui.stop();
	setImmediate(() => process.exit(0));
} else if (scenario === "ordering-under-backpressure") {
	const terminal = new ProcessTerminal();
	const tui = new TuiMainScreen(terminal, { muxDetector: () => false });
	let lines = Array.from({ length: 60 }, (_, idx) => `fill-${idx}-${"A".repeat(2500)}`);
	tui.addChild({ render: () => lines, invalidate: () => {} });
	tui.start();
	for (let attempt = 0; attempt < 40; attempt++) {
		lines = Array.from({ length: 60 }, (_, idx) => `fill-${attempt}-${idx}-${"A".repeat(2500)}`);
		tui.renderNow();
		if (terminal.isWriteBackpressured()) break;
	}
	lines = ["QUEUED_TUI_FRAME_FIRST"];
	tui.renderNow();
	process.stdout.write("OUTSIDE_STDOUT_SECOND\n");
	tui.stop();
	writeCtrl(`ORDER_QUEUED BLOCKED=${terminal.isWriteBackpressured() ? 1 : 0}`);
	const timer = setTimeout(() => process.exit(0), 2000);
	timer.unref();
	process.stdout.once("drain", () => {
		clearTimeout(timer);
		setImmediate(() => process.exit(0));
	});
} else if (scenario === "closed-terminal-detection") {
	process.on("SIGHUP", () => {});
	const terminal = new ProcessTerminal();
	let detectedCode = "";
	process.stdout.on("error", (error: NodeJS.ErrnoException) => {
		detectedCode = error.code ?? error.message;
		writeCtrl(`STDOUT_ERROR=${detectedCode}`);
		process.exit(42);
	});
	process.on("SIGUSR1", () => {
		terminal.write("WRITE_AFTER_CLOSE\n");
		setTimeout(() => {
			writeCtrl(`NO_ERROR_DETECTED code=${detectedCode}`);
			process.exit(0);
		}, 1500);
	});
	terminal.start(
		() => {},
		() => {},
	);
	writeCtrl("READY_FOR_CLOSE");
	const keepalive = setInterval(() => {}, 30_000);
	process.once("exit", () => clearInterval(keepalive));
}
