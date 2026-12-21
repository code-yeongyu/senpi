import { spawn } from "node:child_process";
import { preparesCompileCacheInChild, type RuntimeVersions } from "../compile-cache.ts";
import { takeProgramResumeToken } from "../core/program-resume-token.ts";
import { HOST_STARTUP_EVENTS_ENV } from "../modes/rpc/host-identity-env.ts";
import { runtimeExecArgv } from "../utils/runtime-exec-argv.ts";

/** Marks the first launch's prepare child, so its `main()` prepares and exits and it never starts a child itself. */
export const RUNTIME_PREPARE_CHILD_ENV = "SENPI_RUNTIME_PREPARE_CHILD";

export const PREPARE_CHILD_TIMEOUT_MS = 30_000;

export type PrepareChildOutcome = "prepared" | "failed" | "timed-out";

const ENDING_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export function isRuntimePrepareChild(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[RUNTIME_PREPARE_CHILD_ENV] === "1";
}

/**
 * The step `prepareRuntimeSnapshot` runs once this launch has built its snapshot: a prepare child of the snapshot's
 * entry with this launch's arguments and runtime options. Undefined inside a prepare child, so none starts another.
 */
export function prepareInChild(
	args: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
	versions: RuntimeVersions = process.versions,
): ((entryPath: string) => Promise<PrepareChildOutcome>) | undefined {
	if (isRuntimePrepareChild(env) || !preparesCompileCacheInChild(versions)) return undefined;
	const execArgv = runtimeExecArgv();
	return (entryPath) => runPrepareChild(entryPath, args, { execArgv });
}

/**
 * Runs `entryPath` once as a prepare child and settles when it has ended. The child runs offline with every stdio slot
 * on the null device, holds no descriptor of this process (runtimes mark inherited ones close-on-exec at startup), and
 * gets neither the OSC 7577 token, which `main()` takes from this process later, nor a coordinated start's hand-off.
 * Never rejects: failing to start, a non-zero exit, a signal and outliving `timeoutMs` (the child is killed then) are
 * all outcomes the launch ignores, continuing exactly as without a child.
 */
export async function runPrepareChild(
	entryPath: string,
	args: readonly string[],
	options: { readonly execArgv?: readonly string[]; readonly timeoutMs?: number } = {},
): Promise<PrepareChildOutcome> {
	const env: NodeJS.ProcessEnv = { ...process.env, [RUNTIME_PREPARE_CHILD_ENV]: "1", PI_OFFLINE: "1" };
	await takeProgramResumeToken(env);
	delete env[HOST_STARTUP_EVENTS_ENV];
	return await new Promise<PrepareChildOutcome>((resolve) => {
		let timedOut = false;
		const child = spawn(process.execPath, [...(options.execArgv ?? []), entryPath, ...args], {
			env,
			stdio: "ignore",
			windowsHide: true,
		});
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, options.timeoutMs ?? PREPARE_CHILD_TIMEOUT_MS);
		const settle = (outcome: PrepareChildOutcome): void => {
			clearTimeout(timer);
			for (const signal of ENDING_SIGNALS) process.off(signal, onSignal);
			resolve(outcome);
		};
		// The child dies first. Re-raised only when nothing else listens, so the signal's default action ends this
		// process exactly as it would have without a child; a listener that exists decides instead, as before.
		const onSignal = (signal: NodeJS.Signals): void => {
			child.kill("SIGKILL");
			settle("failed");
			if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
		};
		for (const signal of ENDING_SIGNALS) process.on(signal, onSignal);
		child.once("error", () => settle("failed"));
		child.once("exit", (code) => settle(code === 0 ? "prepared" : timedOut ? "timed-out" : "failed"));
	});
}
