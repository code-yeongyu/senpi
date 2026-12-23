import childProcess, { type ChildProcess, spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { createMovedLayout } from "../moved-path-guard-fixtures.ts";

// A mount that never answers, for real threads: every lookup below HUNG opens a FIFO nobody writes to, which blocks a
// thread of the file pool here and the whole process in the helper.
const HUNG = "/HUNG/";
/** How long a lookup below HUNG takes in the scenario "slow-mount"; every other scenario blocks for good. */
const SLOW_MS = 1200;
const scenario = process.argv[2];
const scratch: string = isMainThread ? process.argv[3] : workerData.scratch;
const fifo = join(scratch, "never-written");
if (isMainThread) spawnSync("mkfifo", [fifo]);

let slowOrHung = true;
const real = { ...fsPromises };
for (const name of ["realpath", "lstat", "stat", "open", "access"] as const) {
	const original = real[name] as (...args: unknown[]) => Promise<unknown>;
	Object.assign(fsPromises, {
		[name]: async (...args: unknown[]) => {
			if (String(args[0]).includes(HUNG) && slowOrHung) {
				if (scenario === "slow-mount") await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
				else await (await real.open(fifo, "r")).close();
			}
			return original(...args);
		},
	});
}
const helpers: ChildProcess[] = [];
const realSpawn = childProcess.spawn;
Object.assign(childProcess, {
	spawn: (command: string, args: string[], options: object) => {
		if (scenario === "helper-missing") command = join(scratch, "no-such-program");
		const wait =
			scenario === "slow-mount"
				? `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${SLOW_MS})`
				: `open(${JSON.stringify(fifo)}, "r")`;
		const block = !slowOrHung
			? ""
			: `{ const fs = require("node:fs"); const open = fs.openSync; const hang = (f) => (p, ...r) => { if (String(p).includes("${HUNG}")) ${wait}; return f(p, ...r); }; fs.lstatSync = hang(fs.lstatSync); fs.statSync = hang(fs.statSync); fs.accessSync = hang(fs.accessSync); const native = hang(fs.realpathSync.native); fs.realpathSync = Object.assign(hang(fs.realpathSync), { native }); fs.openSync = (p, ...r) => open(String(p).includes("${HUNG}") ? ${JSON.stringify(fifo)} : p, ...r); }\n`;
		const child = realSpawn(command, args[0] === "-e" ? ["-e", block + args[1], ...args.slice(2)] : args, options);
		helpers.push(child);
		return child;
	},
});
syncBuiltinESMExports();

const { default: movedPathGuardExtension } =
	await import("../../../src/core/extensions/builtin/moved-path-guard/index.ts");
type Handler = (event: unknown, ctx: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>;
let handler: Handler | undefined;
movedPathGuardExtension({
	registerFilesystemPolicy() {},
	on(_event: string, registered: Handler) {
		handler = registered;
	},
} as unknown as ExtensionAPI);

const layout = createMovedLayout();
const project = join(layout.home, "code");
mkdirSync(project);
async function call(paths: readonly string[]) {
	const startedAt = performance.now();
	const result = await handler?.(
		{ toolName: "bash", input: { command: `touch ${paths.join(" ")}` } },
		{ cwd: project },
	);
	return {
		blocked: result?.block === true,
		reason: result?.reason ?? "",
		ms: Math.round(performance.now() - startedAt),
	};
}
const hung = (index: number) => call(Array.from({ length: 6 }, (_, at) => `${HUNG}m/${index}-${at}`));
const local = (count = 1) => call(Array.from({ length: count }, (_, at) => join(project, `f${at}`)));
const readsWork = async () => {
	const file = join(project, "read-me");
	writeFileSync(file, "text");
	const late = new Promise<string>((resolve) => setTimeout(() => resolve("stuck"), 2000));
	return (await Promise.race([real.readFile(file, "utf8"), late])) === "text";
};
/** Every helper that was started is gone; waits for the last exit. */
const helpersGone = () =>
	Promise.all(
		helpers.map((child) =>
			child.pid === undefined || child.exitCode !== null || child.signalCode !== null
				? undefined
				: new Promise((resolve) => child.once("exit", resolve)),
		),
	).then(() => true);

async function run(): Promise<unknown> {
	switch (isMainThread ? scenario : workerData.role) {
		case "five-hung-calls": {
			const calls = [];
			for (let index = 0; index < 5; index++) calls.push(await hung(index));
			return { calls, local: await local(), reads: await readsWork(), gone: await helpersGone() };
		}
		case "at-once": {
			const calls = await Promise.all([hung(0), hung(1), local()]);
			return { calls, local: await local(), reads: await readsWork(), gone: await helpersGone() };
		}
		case "answers-again": {
			const calls = [await hung(0), await hung(1)];
			// Opening the other end lets every lookup that waits go on, as a mount that comes back does.
			slowOrHung = false;
			await (await real.open(fifo, "r+")).close();
			await new Promise((resolve) => setImmediate(resolve));
			return { calls, again: await hung(2), local: await local(), gone: await helpersGone() };
		}
		case "slow-mount": {
			const calls = [await hung(0)];
			slowOrHung = false;
			await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
			return { calls, again: await hung(1), local: await local(), gone: await helpersGone() };
		}
		case "dead-mount": {
			const mount = process.argv[4];
			symlinkSync(join(mount, "deep"), join(project, "link"));
			symlinkSync("link", join(project, "link-to-link"));
			const calls = [];
			for (const name of ["a", "b", "c", "d", "e"])
				calls.push(await call([join(mount, name), join(mount, `${name}2`)]));
			for (const name of ["link", "link-to-link"]) calls.push(await call([join(project, name, "x")]));
			await new Promise((resolve) => setTimeout(resolve, 500));
			const stuck = helpers.filter((child) => child.exitCode === null && child.signalCode === null).length;
			return { calls, local: await local(287), reads: await readsWork(), started: helpers.length, stuck };
		}
		case "helper-missing":
			return { calls: [await hung(0)], local: await local() };
		case "no-hang":
			return { local: await local(287), started: helpers.length };
		case "hang-in-worker":
			return { calls: [await hung(0)], local: await local() };
		case "fresh-worker":
			return { first: await local(), local: await local() };
		case "workers": {
			const inWorker = (role: string) =>
				new Promise((resolve, reject) => {
					const worker = new Worker(new URL(import.meta.url), {
						workerData: { role, scratch },
						execArgv: ["--import", "tsx"],
					});
					worker.once("message", resolve);
					worker.once("error", reject);
				});
			const hanging = await Promise.all(Array.from({ length: 4 }, () => inWorker("hang-in-worker")));
			return { hanging, fresh: await inWorker("fresh-worker") };
		}
		default:
			throw new Error(`unknown scenario ${scenario}`);
	}
}

// The guard's helpers do not keep a process alive, so waiting for their end has to.
const alive = setInterval(() => {}, 1000);
const outcome = await run();
clearInterval(alive);
layout.cleanup();
if (isMainThread) {
	process.stdout.write(`${JSON.stringify(outcome)}\n`);
	// The blocked threads never end, so neither would this process.
	process.kill(process.pid, "SIGKILL");
} else parentPort?.postMessage(outcome);
