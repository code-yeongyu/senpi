import * as fs from "node:fs";
import { ProcessTerminal } from "../../src/terminal.ts";

const runtimeMode = process.argv[2] ?? "shutdown-title";
const terminal = new ProcessTerminal();
let exited = false;

function fail(tag: string, error: unknown): never {
	const code =
		error && typeof error === "object" && "code" in error ? String((error as NodeJS.ErrnoException).code) : "none";
	const message = error instanceof Error ? error.message : String(error);
	process.stderr.write(`${tag}:${code}:${message}\n`);
	process.exit(99);
}

process.on("uncaughtException", (error) => fail("UNCAUGHT", error));
process.on("unhandledRejection", (error) => fail("UNHANDLED", error));

process.on("SIGHUP", () => {
	if (exited) return;
	exited = true;
	try {
		if (runtimeMode === "running-title") {
			terminal.setTitle("running-on-dead-pty");
		}
		terminal.stop();
		terminal.setTitle("shutdown-title");
		// Wait for the kernel write barrier on stdout fd plus one event-loop turn so any async
		// stream error or unhandled rejection surfaces before exit without a fixed sleep.
		fs.write(process.stdout.fd, Buffer.from(" "), () => {
			setImmediate(() => {
				process.stderr.write("CLEAN_EXIT\n");
				process.exit(0);
			});
		});
	} catch (error) {
		fail("SYNC_THROW", error);
	}
});

terminal.start(
	() => {},
	() => {},
);
process.stderr.write("READY\n");
const keepalive = setInterval(() => {}, 30_000);
process.once("exit", () => clearInterval(keepalive));
