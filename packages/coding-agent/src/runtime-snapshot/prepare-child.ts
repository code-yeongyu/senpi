import { spawn } from "node:child_process";
import { fstatSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { preparesCompileCacheInChild, type RuntimeVersions } from "../compile-cache.ts";
import { takeProgramResumeToken } from "../core/program-resume-token.ts";
import { HOST_STARTUP_EVENTS_ENV } from "../modes/rpc/host-identity-env.ts";
import { isFifoMode } from "../utils/inherited-duplex.ts";
import { runtimeExecArgv } from "../utils/runtime-exec-argv.ts";

/** Marks the first launch's prepare child, so its `main()` prepares and exits and it never starts a child itself. */
export const RUNTIME_PREPARE_CHILD_ENV = "SENPI_RUNTIME_PREPARE_CHILD";

/** Expected parent PID for a prepare child so it can detect reparenting immediately after arming death-watch. */
export const RUNTIME_PREPARE_PARENT_PID_ENV = "SENPI_RUNTIME_PREPARE_PARENT_PID";

/** Inherited pipe descriptor held open by the parent launch; EOF means the parent died (even via SIGKILL). */
export const RUNTIME_PREPARE_LIFETIME_FD_ENV = "SENPI_RUNTIME_PREPARE_LIFETIME_FD";

export const PREPARE_CHILD_TIMEOUT_MS = 30_000;

const SIGNAL_JOIN_FALLBACK_MS = 2_000;
const LIFETIME_PIPE_FD = 3;
const PR_SET_PDEATHSIG = 1;
const SIGKILL_NUMBER = 9;

export type PrepareChildOutcome = "prepared" | "failed" | "timed-out";

const ENDING_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

const PARENT_LIFETIME_BOUND_SYM = Symbol.for("senpi.prepareChild.parentLifetimeBound");

// Out-of-loop worker thread performing a blocking readSync on the inherited parent-death pipe fd.
// Works identically on Node and Bun across Linux and macOS, and preempts synchronous main-thread work.
const WATCHDOG_WORKER_SOURCE = `import { createReadStream } from "node:fs";\nimport { Socket } from "node:net";\nimport { workerData } from "node:worker_threads";\nconst die = () => { try { process.kill(workerData.pid, "SIGKILL"); } catch {} process.exit(1); };\ntry {\n  const stream = process.versions.bun ? createReadStream("", { fd: workerData.fd, autoClose: true }) : new Socket({ fd: workerData.fd, readable: true, writable: false });\n  stream.once("end", die); stream.once("close", die); stream.once("error", die); stream.resume();\n} catch { die(); }`;

export function isRuntimePrepareChild(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[RUNTIME_PREPARE_CHILD_ENV] === "1";
}

function killSelfUncatchably(): never {
	try {
		process.kill(process.pid, "SIGKILL");
	} catch {
		// no-excuse-ok: catch - fall back to immediate exit when SIGKILL delivery fails (e.g. non-POSIX).
	}
	process.exit(1);
}

function armLinuxParentDeathSignal(env: NodeJS.ProcessEnv): void {
	if (process.platform !== "linux") return;
	if (!("Bun" in globalThis)) return;
	if (env.SENPI_PREPARE_SKIP_PDEATHSIG === "1") return;
	try {
		const ffiSpecifier = "bun:ffi";
		const req = (globalThis as { require?: (id: string) => unknown }).require;
		if (typeof req !== "function") return;
		const ffi = req(ffiSpecifier) as {
			dlopen: (
				path: string,
				symbols: { prctl: { args: readonly unknown[]; returns: unknown } },
			) => { symbols: { prctl: (opt: number, arg2: number, arg3: number, arg4: number, arg5: number) => number } };
			FFIType: { i32: unknown; u64: unknown };
		};
		const libc = ffi.dlopen("libc.so.6", {
			prctl: {
				args: [ffi.FFIType.i32, ffi.FFIType.u64, ffi.FFIType.u64, ffi.FFIType.u64, ffi.FFIType.u64],
				returns: ffi.FFIType.i32,
			},
		});
		libc.symbols.prctl(PR_SET_PDEATHSIG, SIGKILL_NUMBER, 0, 0, 0);
	} catch {
		// no-excuse-ok: catch - non-glibc Linux relies on the blocking worker_threads pipe watchdog below.
	}
}

function isReadableChannelFd(fd: number): boolean {
	try {
		const stat = fstatSync(fd);
		return stat.isSocket() || isFifoMode(stat.mode);
	} catch {
		// no-excuse-ok: catch - fd not inherited or already closed.
		return false;
	}
}

function startLifetimePipeWatchdog(lifetimeFd: number): void {
	try {
		const url = new URL(`data:text/javascript;base64,${Buffer.from(WATCHDOG_WORKER_SOURCE).toString("base64")}`);
		const worker = new Worker(url, {
			workerData: { fd: lifetimeFd, pid: process.pid },
		});
		worker.unref();
	} catch {
		// no-excuse-ok: catch - if worker spawn is unavailable, ppid check and Linux PDEATHSIG still guard exit.
	}
}

/**
 * Binds a running prepare child to its parent launch's lifetime before `enableStartupCompileCache()` or any
 * agent-dir/cache writes happen (#9254):
 * - On Linux under Bun, arms `prctl(PR_SET_PDEATHSIG, SIGKILL)` and immediately re-checks `process.ppid` to close
 *   the spawn-to-prctl race.
 * - Cross-platform (Node and Bun, Linux and macOS), spawns an unref'd `worker_threads` worker blocked in
 *   `fs.readSync(fd, ...)` on the inherited lifetime pipe so kernel EOF preempts even synchronous main-thread work
 *   with `SIGKILL`, while never keeping a normally finishing prepare child alive.
 */
export function bindPrepareChildToParentLifetime(env: NodeJS.ProcessEnv = process.env): void {
	const state = process as unknown as Record<symbol, boolean | undefined>;
	if (state[PARENT_LIFETIME_BOUND_SYM] || !isRuntimePrepareChild(env)) return;
	state[PARENT_LIFETIME_BOUND_SYM] = true;

	const expectedParentRaw = env[RUNTIME_PREPARE_PARENT_PID_ENV];
	const expectedParentPid = expectedParentRaw !== undefined ? Number(expectedParentRaw) : 0;

	armLinuxParentDeathSignal(env);
	if (Number.isInteger(expectedParentPid) && expectedParentPid > 0 && process.ppid !== expectedParentPid) {
		killSelfUncatchably();
	}

	const fdRaw = env[RUNTIME_PREPARE_LIFETIME_FD_ENV];
	const lifetimeFd = fdRaw !== undefined ? Number(fdRaw) : NaN;
	if (Number.isInteger(lifetimeFd) && lifetimeFd >= 3 && isReadableChannelFd(lifetimeFd)) {
		startLifetimePipeWatchdog(lifetimeFd);
	}

	// Re-check once after arming the watchdog in case the parent died during startup before arming completed.
	if (Number.isInteger(expectedParentPid) && expectedParentPid > 0 && process.ppid !== expectedParentPid) {
		killSelfUncatchably();
	}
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
 * Runs `entryPath` once as a prepare child and settles when it has ended. The child runs offline with stdio slots
 * 0-2 on the null device, inherits an extra parent-death sentinel pipe on fd 3 (so even an uncatchable parent SIGKILL
 * terminates the child immediately), and gets neither the OSC 7577 token nor a coordinated start's hand-off.
 * On catchable endings (SIGINT, SIGTERM, SIGHUP), the child is killed and joined before the signal is re-raised.
 */
export async function runPrepareChild(
	entryPath: string,
	args: readonly string[],
	options: { readonly execArgv?: readonly string[]; readonly timeoutMs?: number } = {},
): Promise<PrepareChildOutcome> {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		[RUNTIME_PREPARE_CHILD_ENV]: "1",
		[RUNTIME_PREPARE_PARENT_PID_ENV]: String(process.pid),
		[RUNTIME_PREPARE_LIFETIME_FD_ENV]: String(LIFETIME_PIPE_FD),
		PI_OFFLINE: "1",
	};
	await takeProgramResumeToken(env);
	delete env[HOST_STARTUP_EVENTS_ENV];
	return await new Promise<PrepareChildOutcome>((resolve) => {
		let timedOut = false;
		let settled = false;
		let endingSignal: NodeJS.Signals | undefined;
		let joinFallbackTimer: ReturnType<typeof setTimeout> | undefined;
		const child = spawn(process.execPath, [...(options.execArgv ?? []), entryPath, ...args], {
			env,
			stdio: ["ignore", "ignore", "ignore", "pipe"],
			windowsHide: true,
		});
		const lifetimePipe = child.stdio[LIFETIME_PIPE_FD];
		if (lifetimePipe && "on" in lifetimePipe && typeof lifetimePipe.on === "function") {
			lifetimePipe.on("error", () => {
				// no-excuse-ok: catch - child may exit and close fd 3 while parent still holds write end.
			});
		}
		const closeLifetimePipe = (): void => {
			if (lifetimePipe && "destroy" in lifetimePipe && typeof lifetimePipe.destroy === "function") {
				lifetimePipe.destroy();
			}
		};
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, options.timeoutMs ?? PREPARE_CHILD_TIMEOUT_MS);
		const settle = (outcome: PrepareChildOutcome): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (joinFallbackTimer !== undefined) clearTimeout(joinFallbackTimer);
			for (const signal of ENDING_SIGNALS) process.off(signal, onSignal);
			closeLifetimePipe();
			const rethrowSignal = endingSignal;
			resolve(outcome);
			if (rethrowSignal !== undefined && process.listenerCount(rethrowSignal) === 0) {
				process.kill(process.pid, rethrowSignal);
			}
		};
		// Catchable endings (#9254): stop the child and join its exit before re-raising the signal so the child is
		// already gone when the parent's waiter returns.
		const onSignal = (signal: NodeJS.Signals): void => {
			if (endingSignal !== undefined) return;
			endingSignal = signal;
			closeLifetimePipe();
			child.kill("SIGKILL");
			if (child.exitCode !== null || child.signalCode !== null) {
				settle("failed");
				return;
			}
			joinFallbackTimer = setTimeout(() => settle("failed"), SIGNAL_JOIN_FALLBACK_MS);
			joinFallbackTimer.unref();
		};
		for (const signal of ENDING_SIGNALS) process.on(signal, onSignal);
		child.once("error", () => settle("failed"));
		child.once("exit", (code) => {
			settle(endingSignal !== undefined ? "failed" : code === 0 ? "prepared" : timedOut ? "timed-out" : "failed");
		});
	});
}
