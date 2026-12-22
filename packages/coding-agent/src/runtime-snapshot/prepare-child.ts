import { type ChildProcess, spawn } from "node:child_process";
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

/** The launch's `NODE_COMPILE_CACHE`, which a prepare child takes over only once it is bound (see `runPrepareChild`). */
const RUNTIME_PREPARE_COMPILE_CACHE_ENV = "SENPI_RUNTIME_PREPARE_COMPILE_CACHE";

export const PREPARE_CHILD_TIMEOUT_MS = 30_000;

/**
 * How long a prepare child under Node waits for its lifetime watchdog to arm. Arming takes tens of milliseconds, a few
 * hundred on a loaded machine; a child that needs longer than this gives up instead of working unprotected.
 */
const WATCHDOG_ARM_TIMEOUT_MS = 2_000;

/**
 * Ends a prepare child whose watchdog did not arm. A signal other than SIGKILL tells the parent launch why. Windows has
 * no such signal: the child ends by SIGKILL there, and the launch sees only that preparing failed.
 */
const WATCHDOG_NOT_ARMED_SIGNAL: NodeJS.Signals = "SIGALRM";

const SIGNAL_JOIN_FALLBACK_MS = 2_000;
const LIFETIME_PIPE_FD = 3;
const PR_SET_PDEATHSIG = 1;
const SIGKILL_NUMBER = 9;

export type PrepareChildOutcome = "prepared" | "failed" | "timed-out";

const ENDING_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

const PARENT_LIFETIME_BOUND_SYM = Symbol.for("senpi.prepareChild.parentLifetimeBound");

// Worker thread that reads the inherited parent-death pipe on its own event loop, so its EOF ends the process even
// while the main thread runs synchronous work. Under Node it stores and notifies `armed` once its loop has polled the
// pipe: the first setImmediate can run in the turn that attached the reader, the nested one only after a full poll, so
// a parent that was already dead has been seen, and the process killed, before `armed` is ever stored.
const WATCHDOG_WORKER_SOURCE = `import { createReadStream } from "node:fs";\nimport { Socket } from "node:net";\nimport { workerData } from "node:worker_threads";\nconst die = () => { try { process.kill(workerData.pid, "SIGKILL"); } catch {} process.exit(1); };\ntry {\n  const stream = process.versions.bun ? createReadStream("", { fd: workerData.fd, autoClose: true }) : new Socket({ fd: workerData.fd, readable: true, writable: false });\n  stream.once("end", die); stream.once("close", die); stream.once("error", die); stream.resume();\n  const { armed } = workerData;\n  if (armed) setImmediate(() => setImmediate(() => { Atomics.store(armed, 0, 1); Atomics.notify(armed, 0); }));\n} catch { die(); }`;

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

/** Ends this process before it has done any work, because nothing would end it with its parent (#9418). */
function endUnprotectedChild(): never {
	try {
		process.kill(process.pid, WATCHDOG_NOT_ARMED_SIGNAL);
	} catch {
		// no-excuse-ok: catch - Windows does not know this signal; the SIGKILL below ends the child there.
	}
	killSelfUncatchably();
}

/**
 * Starts the watchdog and returns whether this process may work. Under Node that is only once the worker has reported
 * that it watches the pipe: the wait blocks the main thread, so nothing on it can start work in the meantime (#9418).
 * Bun does not wait: `prepareInChild()` starts no child there, so no launch depends on it.
 */
function startLifetimePipeWatchdog(lifetimeFd: number): boolean {
	const armed = "Bun" in globalThis ? undefined : new Int32Array(new SharedArrayBuffer(4));
	try {
		const url = new URL(`data:text/javascript;base64,${Buffer.from(WATCHDOG_WORKER_SOURCE).toString("base64")}`);
		const worker = new Worker(url, {
			workerData: { fd: lifetimeFd, pid: process.pid, armed },
		});
		worker.unref();
	} catch {
		// no-excuse-ok: catch - reported to the caller: without a worker, a child under Node must not work.
		return armed === undefined;
	}
	return armed === undefined || Atomics.wait(armed, 0, 0, WATCHDOG_ARM_TIMEOUT_MS) !== "timed-out";
}

/**
 * Binds a running prepare child to its parent launch's lifetime before `enableStartupCompileCache()` or any
 * agent-dir/cache writes happen (#9254):
 * - On Linux under Bun, arms `prctl(PR_SET_PDEATHSIG, SIGKILL)` and immediately re-checks `process.ppid` to close
 *   the spawn-to-prctl race.
 * - Cross-platform (Node and Bun, Linux and macOS), spawns an unref'd `worker_threads` worker that reads the inherited
 *   lifetime pipe, so its EOF preempts even synchronous main-thread work with `SIGKILL`, while never keeping a normally
 *   finishing prepare child alive.
 * - Under Node, where that worker is the only guard, returns only once it is armed (#9418). If it cannot arm, or not
 *   within `WATCHDOG_ARM_TIMEOUT_MS`, the child ends without having worked: preparing only makes the first launch
 *   faster, while an unprotected child can keep writing after its launch is gone. The launch logs that and continues
 *   unprepared. An armed watchdog still has to be scheduled after the parent's death, so a write of that moment remains
 *   possible.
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
	let mayWork: boolean;
	if (Number.isInteger(lifetimeFd) && lifetimeFd >= 3 && isReadableChannelFd(lifetimeFd)) {
		mayWork = startLifetimePipeWatchdog(lifetimeFd);
	} else {
		// No pipe was handed over (a child nobody waits for), or it is unusable: only POSIX Node promised one works.
		mayWork = fdRaw === undefined || "Bun" in globalThis || process.platform === "win32";
	}

	// Re-check once after arming the watchdog in case the parent died during startup before arming completed.
	if (Number.isInteger(expectedParentPid) && expectedParentPid > 0 && process.ppid !== expectedParentPid) {
		killSelfUncatchably();
	}
	if (!mayWork) endUnprotectedChild();

	const compileCache = env[RUNTIME_PREPARE_COMPILE_CACHE_ENV];
	if (compileCache !== undefined) {
		env.NODE_COMPILE_CACHE = compileCache;
		delete env[RUNTIME_PREPARE_COMPILE_CACHE_ENV];
	}
}

/** Loaded only for this rare entry: the log's redaction would otherwise join the launcher's static import graph. */
async function recordUnarmedWatchdog(): Promise<void> {
	try {
		const { appendDebugLogEntry } = await import("../core/hidden-stdout-log.ts");
		appendDebugLogEntry(
			"runtime prepare child ended without preparing",
			`its parent-lifetime watchdog did not arm (limit ${WATCHDOG_ARM_TIMEOUT_MS} ms); this launch continues unprepared`,
		);
	} catch {
		// no-excuse-ok: catch - the entry is a trace; an unwritable log must never fail the launch.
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
 * The child starts without `NODE_COMPILE_CACHE`: Node writes an enabled cache even when a process kills itself, so a
 * child that ends because its parent is gone would write then (#9418). Binding hands the directory over.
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
	if (env.NODE_COMPILE_CACHE !== undefined) {
		env[RUNTIME_PREPARE_COMPILE_CACHE_ENV] = env.NODE_COMPILE_CACHE;
		delete env.NODE_COMPILE_CACHE;
	}
	await takeProgramResumeToken(env);
	delete env[HOST_STARTUP_EVENTS_ENV];
	return await new Promise<PrepareChildOutcome>((resolve) => {
		let timedOut = false;
		let settled = false;
		let endingSignal: NodeJS.Signals | undefined;
		let joinFallbackTimer: ReturnType<typeof setTimeout> | undefined;
		let child: ChildProcess;
		const closeLifetimePipe = (): void => {
			const lifetimePipe = child.stdio[LIFETIME_PIPE_FD];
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
		// Before the spawn: a signal that arrives as soon as the child runs must find the handler, or its default action
		// ends this process and leaves the child (#9418). Handlers run on the event loop, so `child` is assigned by then.
		for (const signal of ENDING_SIGNALS) process.on(signal, onSignal);
		try {
			child = spawn(process.execPath, [...(options.execArgv ?? []), entryPath, ...args], {
				env,
				stdio: ["ignore", "ignore", "ignore", "pipe"],
				windowsHide: true,
			});
		} catch {
			// no-excuse-ok: catch - failing to start is an outcome the launch ignores, like the "error" event below.
			clearTimeout(timer);
			for (const signal of ENDING_SIGNALS) process.off(signal, onSignal);
			resolve("failed");
			return;
		}
		const lifetimePipe = child.stdio[LIFETIME_PIPE_FD];
		if (lifetimePipe && "on" in lifetimePipe && typeof lifetimePipe.on === "function") {
			lifetimePipe.on("error", () => {
				// no-excuse-ok: catch - child may exit and close fd 3 while parent still holds write end.
			});
		}
		child.once("error", () => settle("failed"));
		child.once("exit", (code, signal) => {
			if (signal === WATCHDOG_NOT_ARMED_SIGNAL && endingSignal === undefined) {
				void recordUnarmedWatchdog().then(() => settle("failed"));
				return;
			}
			settle(endingSignal !== undefined ? "failed" : code === 0 ? "prepared" : timedOut ? "timed-out" : "failed");
		});
	});
}
