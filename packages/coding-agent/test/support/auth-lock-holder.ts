/** Holds a store's proper-lockfile lock from a second, real process, as another running engine does. */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";

const HOLDER = [
	"const lockfile = require('proper-lockfile');",
	"lockfile.lock(process.argv[1], { realpath: false }).then((release) => {",
	"  process.stdout.write('HELD\\n');",
	"  process.stdin.once('data', () => release().then(() => process.exit(0)));",
	"});",
].join("\n");

/** Resolves once the lock is held; the returned function releases it and resolves when the holder has exited. */
export async function holdLockFromAnotherProcess(path: string) {
	const child: ChildProcessWithoutNullStreams = spawn(process.execPath, ["-e", HOLDER, path], { cwd: process.cwd() });
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("the lock holder never held the lock")), 10_000);
		child.stdout.on("data", (chunk) => {
			if (String(chunk).includes("HELD")) {
				clearTimeout(timer);
				resolve();
			}
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			reject(new Error(`the lock holder exited ${code}`));
		});
	});
	return () =>
		new Promise<void>((resolve) => {
			child.once("exit", () => resolve());
			child.stdin.end("\n");
		});
}
