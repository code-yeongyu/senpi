import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { resolve } from "node:path";
import type { Duplex } from "node:stream";
import { WINDOWS_STOP_LOOKUP_MS } from "../runtime/windows-process-tree.mjs";
import { WindowsJobEventReader } from "../runtime/windows-job-supervisor.mjs";
import type { NativePtyLoadResult } from "./native-loader.ts";
import {
	LeftoverProcessGroup,
	recordWindowsRootIdentity,
	terminateChildTree,
	terminateWindowsTree,
	type WindowsTreeStop,
} from "./process-tree.ts";
import { settledWithin } from "./session-exit.ts";
import {
	encodeWindowsJobStart,
	mergeChildEnvironment,
	newWindowsJobToken,
	openWindowsJobControl,
	rememberWindowsJobSupervisorFailure,
	resolveWindowsJobSupervisor,
	supervisorEnvironment,
	type OpenWindowsJobControl,
	type WindowsJobEvent,
	type WindowsJobOwnership,
	type WindowsJobSupervisor,
	windowsJobPipeName,
	windowsJobSupervisorFailure,
	windowsJobSupervisorScriptPath,
} from "./windows-job-supervisor.ts";

export { terminateChildTree } from "./process-tree.ts";

export interface PipeFallbackSessionOptions {
	readonly command: string;
	readonly args?: readonly string[];
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly timeoutMs?: number;
	/** Output that arrives after the shell's exit holds the exit back until it pauses, so no tail is cut. */
	readonly drainWhileWriting?: boolean;
	/** Overrides the Windows job supervisor lookup (tests, embedders); null forces the unowned fallback. */
	readonly windowsJobSupervisor?: WindowsJobSupervisor | null;
	/** Overrides the control channel (tests); defaults to a named pipe server. */
	readonly openWindowsJobControl?: OpenWindowsJobControl;
}

export interface PipeFallbackSessionError {
	readonly code: "spawn_error";
	readonly message: string;
	/** Node's name for the cause, `ENOENT` for example, when there is one. */
	readonly errno?: string;
}

export interface PipeFallbackSessionExit {
	readonly exitCode: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly timedOut: boolean;
	readonly error?: PipeFallbackSessionError;
}

export type PipeFallbackOperationResult =
	| {
			readonly ok: true;
			readonly note: string;
	  }
	| {
			readonly ok: false;
			readonly code: "exited" | "not_pty" | "not_started" | "stdin_unavailable";
			readonly note: string;
	  };

type ChildProcessHandle = ReturnType<typeof spawn>;
type OutputStream = "stdout" | "stderr";
type DataHandler = (chunk: Buffer, stream: OutputStream) => void;
type ExitHandler = (exit: PipeFallbackSessionExit) => void;

interface WindowsJobState {
	readonly reader: WindowsJobEventReader;
	readonly leftoverGone: Promise<void>;
	readonly markLeftoverGone: () => void;
	closeControl: (() => void) | undefined;
	socket: Duplex | null;
	shellPid: number | undefined;
	shellExitCode: number | undefined;
	/** Output streams that something may still write to; the supervisor lets go of them once the shell runs. */
	openOutputs: number;
	leftoverPending: boolean;
	reportedError: string | undefined;
	supervisorError: string | undefined;
	launchedError: string | undefined;
	startFrameSent: boolean;
	socketEnded: boolean;
	childExit: { exitCode: number | null; signal: NodeJS.Signals | null; closed: boolean } | undefined;
	finalized: boolean;
	pipeEndTimer: ReturnType<typeof setTimeout> | undefined;
}

const PIPE_FALLBACK_NOTE =
	"Running with child_process pipe fallback because no PTY backend is active; terminal screen state and resize are unavailable.";

/**
 * How long stdout/stderr may keep draining after the child exits. 'close' waits for every holder of
 * the pipes, so a grandchild the command left running would hold the exit for its whole life; the
 * native PTY settles when the shell exits (senpi#6201).
 */
const EXIT_DRAIN_GRACE_MS = 250;
/** With `drainWhileWriting`, output extends the drain this long at most: a program left with `&` can print forever (senpi#10202). */
const EXIT_DRAIN_EXTENDED_MS = 750;
/** After the supervisor process closed, how long to keep reading its control pipe before settling anyway. */
const PIPE_END_GRACE_MS = 250;

export function isPipeFallbackForced(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	const value = env.SENPI_PTY_FORCE_PIPE;
	return value === "1" || value === "true";
}

export function shouldUsePipeFallback(
	nativeLoadResult: NativePtyLoadResult,
	env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	return isPipeFallbackForced(env) || nativeLoadResult.native === null;
}

function normalizeSpawnError(command: string, error: Error & { code?: unknown }): PipeFallbackSessionError {
	return {
		code: "spawn_error",
		message: `Failed to spawn pipe fallback command "${command}": ${error.message}`,
		...(typeof error.code === "string" ? { errno: error.code } : {}),
	};
}

function toBuffer(chunk: string | Buffer): Buffer {
	return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
}

function validateTimeout(timeoutMs: number | undefined): void {
	if (timeoutMs === undefined) return;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new Error("Invalid timeoutMs: must be a finite positive number");
	}
}

export class PipeFallbackSession {
	readonly backend = "pipe-fallback";
	readonly note = PIPE_FALLBACK_NOTE;
	readonly options: PipeFallbackSessionOptions;
	private child: ChildProcessHandle | null = null;
	private exitResult: PipeFallbackSessionExit | null = null;
	private exitPromise: Promise<PipeFallbackSessionExit>;
	private resolveExit: ((exit: PipeFallbackSessionExit) => void) | null = null;
	private spawnError: PipeFallbackSessionError | undefined;
	private timedOut = false;
	private timeoutHandle: NodeJS.Timeout | undefined;
	private drainHandle: NodeJS.Timeout | undefined;
	private drainExtendsUntil = 0;
	private writesOnAtExit = false;
	private readonly leftover = new LeftoverProcessGroup();
	/** Windows only: the root's creation time, read at start while its handle is held (see recordWindowsRootIdentity). */
	private windowsRootIdentity: Promise<bigint> | undefined;
	/** Windows only: the last kill of a shell that was still running. */
	private windowsStop: WindowsTreeStop | undefined;
	/** Windows only: the job supervisor and its control pipe when the shell runs owned by a Job Object. */
	private windowsJob: WindowsJobState | undefined;
	private windowsSupervisor: WindowsJobSupervisor | undefined;
	private windowsJobFallbackReason: string | undefined;
	private killed = false;
	private startedPromise: Promise<void> = Promise.resolve();
	private resolveStarted: (() => void) | null = null;
	private readonly dataHandlers = new Set<DataHandler>();
	private readonly exitHandlers = new Set<ExitHandler>();

	constructor(options: PipeFallbackSessionOptions) {
		this.options = {
			...options,
			args: options.args ? [...options.args] : undefined,
			env: options.env ? { ...options.env } : undefined,
		};
		this.exitPromise = new Promise((resolve) => {
			this.resolveExit = resolve;
		});
	}

	get pid(): number | undefined {
		return this.windowsJob?.shellPid ?? this.child?.pid;
	}

	get processGroupId(): number | undefined {
		return process.platform === "win32" ? undefined : this.child?.pid;
	}

	/** Which Windows path this session took: a Job Object, or the unowned lookup fallback. */
	get windowsJobOwnership(): WindowsJobOwnership | undefined {
		if (process.platform !== "win32") return undefined;
		if (this.windowsJob !== undefined) return { kind: "job" };
		return {
			kind: "fallback",
			...(this.windowsJobFallbackReason === undefined ? {} : { reason: this.windowsJobFallbackReason }),
		};
	}

	start(): this {
		if (this.exitResult !== null) throw new Error("Cannot restart exited pipe fallback session");
		if (this.child !== null) throw new Error("Pipe fallback session has already been started");
		validateTimeout(this.options.timeoutMs);

		if (process.platform === "win32" && this.options.windowsJobSupervisor !== null) {
			const supervisor = this.options.windowsJobSupervisor ?? resolveWindowsJobSupervisor();
			if (supervisor !== undefined) {
				const remembered = windowsJobSupervisorFailure(supervisor);
				if (remembered !== undefined) {
					this.startDirect(remembered);
					return this;
				}
				let fallbackReason: string | undefined;
				try {
					this.startWithWindowsJob(supervisor);
					return this;
				} catch (error) {
					fallbackReason = error instanceof Error ? error.message : String(error);
					rememberWindowsJobSupervisorFailure(supervisor, fallbackReason);
					this.cleanupSupervisor();
				}
				this.startDirect(fallbackReason);
				return this;
			}
		}
		this.startDirect();
		return this;
	}

	private startDirect(reason?: string): void {
		this.windowsJob = undefined;
		this.child = null;
		this.markStarted();
		if (reason !== undefined) this.windowsJobFallbackReason = reason;
		this.startedPromise = Promise.resolve();
		try {
			const child = spawn(this.options.command, [...(this.options.args ?? [])], {
				cwd: this.options.cwd,
				env: this.options.env ? { ...process.env, ...this.options.env } : process.env,
				stdio: ["pipe", "pipe", "pipe"],
				// Detach on POSIX so the child leads its own session with no
				// controlling terminal. Without this, a tty-reading program (e.g. a
				// sudo password prompt) opens /dev/tty — the user's real terminal —
				// and races the TUI's raw-mode stdin reader byte-by-byte, splitting
				// keystrokes and Kitty escape sequences between the two readers.
				// Detached, the /dev/tty open fails with a clear error instead.
				detached: process.platform !== "win32",
				windowsHide: true,
			});
			this.child = child;
			if (process.platform === "win32" && child.pid !== undefined) {
				this.windowsRootIdentity = recordWindowsRootIdentity(child, child.pid);
			}
			child.stdout?.on("data", (chunk: string | Buffer) => this.emitData(toBuffer(chunk), "stdout"));
			child.stderr?.on("data", (chunk: string | Buffer) => this.emitData(toBuffer(chunk), "stderr"));
			child.stdin?.on("error", () => {});
			child.on("error", (error: Error) => {
				this.spawnError = normalizeSpawnError(this.options.command, error);
			});
			const settleChildExit = (exitCode: number | null, signal: NodeJS.Signals | null) => {
				this.settleExit({
					exitCode: this.spawnError ? null : exitCode,
					signal,
					timedOut: this.timedOut,
					error: this.spawnError,
				});
			};
			child.on("exit", (exitCode, signal) => {
				this.startDrain(() => settleChildExit(exitCode, signal));
			});
			child.on("close", settleChildExit);
			if (this.options.timeoutMs !== undefined) {
				this.timeoutHandle = setTimeout(() => {
					this.timedOut = true;
					this.kill("SIGTERM");
				}, this.options.timeoutMs);
			}
		} catch (error) {
			const cause = error instanceof Error ? error : new Error(String(error));
			this.settleExit({
				exitCode: null,
				signal: null,
				timedOut: false,
				error: normalizeSpawnError(this.options.command, cause),
			});
		}
	}

	private cleanupSupervisor(): void {
		const state = this.windowsJob;
		this.windowsJob = undefined;
		if (state !== undefined) {
			if (state.pipeEndTimer) clearTimeout(state.pipeEndTimer);
			state.pipeEndTimer = undefined;
			state.closeControl?.();
			state.socket?.destroy();
		}
		if (this.timeoutHandle) clearTimeout(this.timeoutHandle);
		this.timeoutHandle = undefined;
		if (this.drainHandle) clearTimeout(this.drainHandle);
		this.drainHandle = undefined;
		const child = this.child;
		this.child = null;
		if (child !== null) {
			for (const stream of [child.stdout, child.stderr, child.stdin]) {
				(stream as { unref?: () => void } | null)?.unref?.();
			}
			if (child.exitCode === null && child.signalCode === null) {
				(child as { unref?: () => void }).unref?.();
				child.kill("SIGKILL");
			}
		}
	}

	private supervisorFailed(state: WindowsJobState, reason: string): void {
		if (this.windowsJob !== state || this.killed || this.exitResult !== null) return;
		if (this.windowsSupervisor !== undefined) rememberWindowsJobSupervisorFailure(this.windowsSupervisor, reason);
		this.cleanupSupervisor();
		this.startDirect(reason);
	}

	private startWithWindowsJob(supervisor: WindowsJobSupervisor): void {
		const token = newWindowsJobToken();
		const pipeName = windowsJobPipeName(token);
		const secret = newWindowsJobToken();
		const scriptPath = windowsJobSupervisorScriptPath();
		this.windowsSupervisor = supervisor;
		this.startedPromise = new Promise<void>((resolve) => {
			this.resolveStarted = resolve;
		});
		let markLeftoverGone = (): void => {};
		const leftoverGone = new Promise<void>((resolve) => {
			markLeftoverGone = resolve;
		});
		const state: WindowsJobState = {
			reader: new WindowsJobEventReader(),
			leftoverGone,
			markLeftoverGone,
			closeControl: undefined,
			socket: null,
			shellPid: undefined,
			shellExitCode: undefined,
			openOutputs: 2,
			leftoverPending: false,
			reportedError: undefined,
			supervisorError: undefined,
			launchedError: undefined,
			startFrameSent: false,
			socketEnded: false,
			childExit: undefined,
			finalized: false,
			pipeEndTimer: undefined,
		};
		this.windowsJob = state;
		const control = (this.options.openWindowsJobControl ?? openWindowsJobControl)(pipeName, secret);
		state.closeControl = control.close;
		void control.connected.catch(() => {});

		const child = spawn(supervisor.path, ["--no-env-file", "--no-install", scriptPath, pipeName], {
			cwd: dirname(scriptPath),
			env: supervisorEnvironment(supervisor, process.env, secret),
			stdio: ["pipe", "pipe", "pipe"],
			detached: false,
			windowsHide: true,
		});
		this.child = child;
		child.stdout?.on("data", (chunk: string | Buffer) => this.emitData(toBuffer(chunk), "stdout"));
		child.stderr?.on("data", (chunk: string | Buffer) => this.emitData(toBuffer(chunk), "stderr"));
		for (const stream of [child.stdout, child.stderr])
			stream?.once("end", () => {
				state.openOutputs -= 1;
				this.settleWindowsShellExit(state);
			});
		child.stdin?.on("error", () => {});
		child.on("error", (error: Error) => {
			if (this.windowsJob === state && state.shellPid === undefined && !this.killed)
				this.supervisorFailed(state, error.message);
		});
		child.on("exit", (exitCode, signal) => this.handleWindowsJobChildExit(state, exitCode, signal, false));
		child.on("close", (exitCode, signal) => this.handleWindowsJobChildExit(state, exitCode, signal, true));
		if (this.options.timeoutMs !== undefined) {
			this.timeoutHandle = setTimeout(() => {
				this.timedOut = true;
				this.kill("SIGTERM");
			}, this.options.timeoutMs);
		}
		let startFrame: Buffer | undefined;
		void control.connected.then(
			(socket) => {
				if (this.windowsJob !== state || state.childExit !== undefined || startFrame === undefined) {
					socket.destroy();
					return;
				}
				state.socket = socket;
				socket.on("data", (chunk: Buffer) => this.handleWindowsJobEvents(state, chunk));
				socket.on("error", () => {});
				socket.on("end", () => {
					state.socketEnded = true;
					if (state.pipeEndTimer) clearTimeout(state.pipeEndTimer);
					state.pipeEndTimer = undefined;
					this.decideSupervisorEnd(state);
				});
				socket.on("close", () => {
					state.socketEnded = true;
					if (state.pipeEndTimer) clearTimeout(state.pipeEndTimer);
					state.pipeEndTimer = undefined;
					this.decideSupervisorEnd(state);
				});
				(socket as Duplex & { resume?: () => void }).resume?.();
				state.startFrameSent = true;
				socket.write(startFrame);
			},
			(error: unknown) => {
				this.supervisorFailed(state, error instanceof Error ? error.message : String(error));
			},
		);
		try {
			startFrame = encodeWindowsJobStart({
				command: this.options.command,
				args: [...(this.options.args ?? [])],
				cwd: resolve(this.options.cwd ?? ""),
				env: mergeChildEnvironment(this.options.env ?? {}),
				parentPid: process.pid,
				pipe: pipeName,
			});
		} catch (error) {
			const cause = error instanceof Error ? error : new Error(String(error));
			const spawnError = normalizeSpawnError(this.options.command, cause);
			this.cleanupSupervisor();
			this.markStarted();
			if (this.exitResult === null)
				this.settleExit({ exitCode: null, signal: null, timedOut: false, error: spawnError });
			return;
		}
	}

	private markStarted(): void {
		const resolve = this.resolveStarted;
		this.resolveStarted = null;
		resolve?.();
	}

	private unrefSupervisor(): void {
		const child = this.child;
		if (child === null) return;
		(child as { unref?: () => void }).unref?.();
		for (const stream of [child.stdout, child.stderr, child.stdin]) {
			(stream as { unref?: () => void } | null)?.unref?.();
		}
	}

	private handleWindowsJobEvents(state: WindowsJobState, chunk: Buffer): void {
		if (this.windowsJob !== state) return;
		for (const event of state.reader.push(chunk) as readonly WindowsJobEvent[]) {
			if (event.event === "started") {
				state.shellPid = event.pid;
				this.markStarted();
			} else if (event.event === "exit") {
				state.shellExitCode = event.code;
				state.leftoverPending = true;
				if (this.drainHandle) clearTimeout(this.drainHandle);
				this.startDrain(() => this.settleShellExit(event.code));
				this.settleWindowsShellExit(state);
			} else if (event.event === "emptied") {
				this.markWindowsJobLeftoverGone(state);
			} else if (event.event === "error") {
				state.reportedError = event.message;
				if (event.stage === "shell") {
					this.spawnError ??= normalizeSpawnError(
						this.options.command,
						Object.assign(new Error(event.message), { code: event.errno }),
					);
					this.markStarted();
				} else if (event.stage === "supervisor") {
					state.supervisorError = event.message;
				} else {
					state.launchedError = event.message;
				}
			}
		}
	}

	/** The shell ended and nobody can write any more. The supervisor may stay for what is left in its job (senpi#10129). */
	private settleWindowsShellExit(state: WindowsJobState): void {
		if (this.windowsJob !== state || state.shellExitCode === undefined || state.openOutputs > 0) return;
		this.settleShellExit(state.shellExitCode);
	}

	private settleShellExit(exitCode: number): void {
		this.settleExit({
			exitCode: this.spawnError ? null : exitCode,
			signal: null,
			timedOut: this.timedOut,
			error: this.spawnError,
		});
	}

	private markWindowsJobLeftoverGone(state: WindowsJobState): void {
		state.leftoverPending = false;
		state.markLeftoverGone();
	}

	private handleWindowsJobChildExit(
		state: WindowsJobState,
		exitCode: number | null,
		signal: NodeJS.Signals | null,
		closed: boolean,
	): void {
		if (this.windowsJob !== state) return;
		this.markWindowsJobLeftoverGone(state);
		if (state.childExit === undefined) state.childExit = { exitCode, signal, closed };
		else if (closed) state.childExit.closed = true;
		if (!closed) return;
		if (state.shellExitCode !== undefined) {
			if (state.pipeEndTimer) clearTimeout(state.pipeEndTimer);
			state.pipeEndTimer = undefined;
			const shellExitCode = state.shellExitCode;
			state.closeControl?.();
			state.socket?.destroy();
			this.markStarted();
			this.settleShellExit(shellExitCode);
			return;
		}
		if (state.socket === null || state.socketEnded) {
			state.socketEnded = true;
			if (state.pipeEndTimer) clearTimeout(state.pipeEndTimer);
			state.pipeEndTimer = undefined;
			this.decideSupervisorEnd(state);
			return;
		}
		if (state.pipeEndTimer === undefined) {
			state.pipeEndTimer = setTimeout(() => {
				state.pipeEndTimer = undefined;
				state.socketEnded = true;
				this.decideSupervisorEnd(state);
			}, PIPE_END_GRACE_MS);
		}
	}

	/**
	 * The one exhaustive decision after the supervisor exited and its control pipe was read to its end (or the bounded
	 * wait for that end passed). Every state settles: the shell's exit, a killed exit, a spawn error, or the uncertain
	 * "may have started" error; only certainty that no shell started falls back to running the command directly.
	 */
	private decideSupervisorEnd(state: WindowsJobState): void {
		if (this.windowsJob !== state || state.finalized || state.childExit === undefined || !state.socketEnded) return;
		state.finalized = true;
		const { exitCode, signal } = state.childExit;
		this.markStarted();
		if (this.exitResult !== null) return;
		const finish = (result: PipeFallbackSessionExit) => {
			state.closeControl?.();
			state.socket?.destroy();
			this.settleExit(result);
		};
		if (state.shellExitCode !== undefined) {
			const shellExitCode = state.shellExitCode;
			finish({
				exitCode: this.spawnError ? null : shellExitCode,
				signal: null,
				timedOut: this.timedOut,
				error: this.spawnError,
			});
			return;
		}
		if (this.killed) {
			finish({
				exitCode: this.spawnError ? null : exitCode,
				signal,
				timedOut: this.timedOut,
				error: this.spawnError,
			});
			return;
		}
		if (this.spawnError !== undefined) {
			finish({ exitCode: null, signal, timedOut: this.timedOut, error: this.spawnError });
			return;
		}
		if (state.launchedError !== undefined) {
			const message = `the command may have started and was ended with its job: ${state.launchedError}`;
			this.spawnError = this.spawnError ?? { code: "spawn_error", message };
			finish({ exitCode: null, signal, timedOut: this.timedOut, error: this.spawnError });
			return;
		}
		if (state.shellPid !== undefined) {
			finish({ exitCode, signal, timedOut: this.timedOut, error: undefined });
			return;
		}
		if (state.supervisorError !== undefined || !state.startFrameSent) {
			const reason =
				state.supervisorError ??
				`the Windows job supervisor exited before receiving the start message (exit code ${exitCode ?? "unknown"})`;
			if (this.windowsSupervisor !== undefined) rememberWindowsJobSupervisorFailure(this.windowsSupervisor, reason);
			this.cleanupSupervisor();
			this.startDirect(reason);
			return;
		}
		const message = `the command may have started and was ended with its job: the Windows job supervisor ended after the start message was sent (exit code ${exitCode ?? "unknown"})`;
		this.spawnError = this.spawnError ?? { code: "spawn_error", message };
		finish({ exitCode: null, signal, timedOut: this.timedOut, error: this.spawnError });
	}

	onData(handler: DataHandler): () => void {
		this.dataHandlers.add(handler);
		return () => this.dataHandlers.delete(handler);
	}

	onExit(handler: ExitHandler): () => void {
		const exitResult = this.exitResult;
		if (exitResult !== null) queueMicrotask(() => handler(exitResult));
		else this.exitHandlers.add(handler);
		return () => this.exitHandlers.delete(handler);
	}

	write(data: string | Uint8Array): PipeFallbackOperationResult {
		if (this.exitResult !== null) {
			return { ok: false, code: "exited", note: "Cannot write to pipe fallback stdin: session has exited." };
		}
		if (this.child === null) {
			return {
				ok: false,
				code: "not_started",
				note: "Cannot write to pipe fallback stdin: session has not started.",
			};
		}
		if (!this.child.stdin || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
			return {
				ok: false,
				code: "stdin_unavailable",
				note: "Cannot write to pipe fallback stdin: child stdin is unavailable.",
			};
		}
		const accepted = this.child.stdin.write(data);
		return {
			ok: true,
			note: accepted
				? "Wrote stdin through child_process pipe fallback; this is not a PTY."
				: "Queued stdin through child_process pipe fallback with stream backpressure; this is not a PTY.",
		};
	}

	closeInput(): PipeFallbackOperationResult {
		if (this.exitResult !== null) {
			return { ok: false, code: "exited", note: "Cannot close pipe fallback stdin: session has exited." };
		}
		if (this.child === null) {
			return { ok: false, code: "not_started", note: "Cannot close pipe fallback stdin: session has not started." };
		}
		this.child.stdin?.end();
		return { ok: true, note: "Closed child_process pipe fallback stdin." };
	}

	resize(cols: number, rows: number): PipeFallbackOperationResult {
		return {
			ok: false,
			code: "not_pty",
			note: `Cannot resize pipe fallback session to ${cols}x${rows}: child_process pipes are not a PTY; session is still valid.`,
		};
	}

	kill(signal: NodeJS.Signals = "SIGTERM"): PipeFallbackOperationResult {
		if (this.exitResult !== null) {
			if (this.windowsJob?.leftoverPending === true) {
				this.killed = true;
				this.child?.kill(signal);
				return {
					ok: true,
					note: `Sent ${signal} to the Windows job of the exited session; its remaining programs end with it.`,
				};
			}
			const pgid = this.leftover.signal(signal);
			if (pgid !== undefined)
				return {
					ok: true,
					note: `Sent ${signal} to what the exited session left in its process group (pgid ${pgid}).`,
				};
			return { ok: false, code: "exited", note: "Cannot kill pipe fallback session: session has exited." };
		}
		if (this.child === null) {
			return { ok: false, code: "not_started", note: "Cannot kill pipe fallback session: session has not started." };
		}
		const child = this.child;
		const pid = child.pid;
		if (this.windowsJob !== undefined) {
			this.killed = true;
			if (child.exitCode === null && child.signalCode === null) child.kill(signal);
			return {
				ok: true,
				note: `Requested termination of the Windows job supervisor (pid ${pid}) and every program in its job.`,
			};
		}
		if (this.windowsRootIdentity !== undefined && pid !== undefined) {
			this.windowsStop = terminateWindowsTree(child, pid, signal, this.windowsRootIdentity);
			return { ok: true, note: `Requested termination of child_process pipe fallback process tree (pid ${pid}).` };
		}
		const route = terminateChildTree(this.child, signal);
		if (route === "none") {
			return {
				ok: false,
				code: "not_started",
				note: "Cannot kill pipe fallback session: its process never started.",
			};
		}
		if (route === "group") {
			return { ok: true, note: `Sent ${signal} to child_process pipe fallback process group (pgid ${pid}).` };
		}
		return { ok: true, note: `Sent ${signal} to child_process pipe fallback session.` };
	}

	waitExit(): Promise<PipeFallbackSessionExit> {
		return this.exitPromise;
	}

	/** Resolves once the shell's pid is known (or the supervisor failed before starting it). */
	whenStarted(): Promise<void> {
		return this.startedPromise;
	}

	/** See TerminalSessionHandle.stopLookupMs. */
	get stopLookupMs(): number | undefined {
		if (this.windowsJob !== undefined) return undefined;
		return this.windowsRootIdentity === undefined ? undefined : WINDOWS_STOP_LOOKUP_MS;
	}

	/** See TerminalSessionHandle.programsUnaccounted. */
	async programsUnaccounted(graceMs: number): Promise<string | undefined> {
		if (this.windowsJob !== undefined) {
			if (this.exitResult === null || !this.windowsJob.leftoverPending) return undefined;
			const gone = await this.waitLeftoverGone(graceMs);
			return gone ? undefined : "programs the shell started are still in the Windows job after the stop";
		}
		if (this.windowsRootIdentity === undefined) return undefined;
		const stop = this.windowsStop;
		if (stop === undefined) return "the shell ended before the stop, so nothing was looked up";
		const failure = await settledWithin(stop.failure, graceMs);
		return failure === null
			? `${stop.step} was not finished when the stop's last wait (${graceMs} ms) ended`
			: failure;
	}

	/** After the settle, whether processes the command started are still in its process group (senpi#6201). */
	leftoverAlive(): boolean {
		return this.exitResult !== null && (this.leftover.alive() || this.windowsJob?.leftoverPending === true);
	}

	waitLeftoverGone(graceMs: number): Promise<boolean> {
		if (this.windowsJob !== undefined) {
			const state = this.windowsJob;
			if (!state.leftoverPending) return Promise.resolve(true);
			return new Promise((resolve) => {
				let settled = false;
				const timer = setTimeout(() => {
					if (settled) return;
					settled = true;
					resolve(false);
				}, graceMs);
				timer.unref?.();
				void state.leftoverGone.then(() => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					resolve(true);
				});
			});
		}
		return this.leftover.waitGone(graceMs);
	}

	/** Whether a program was still printing when the exit was told: what it printed after that is not part of the output. */
	get outputCut(): boolean {
		return this.writesOnAtExit;
	}

	/** Resolves once nothing that the command started in its Windows job runs any more; at once without a job. */
	whenProgramsGone(): Promise<void> {
		return this.windowsJob?.leftoverPending === true ? this.windowsJob.leftoverGone : Promise.resolve();
	}

	/** `settle` runs a turn of the event loop after the drain, which reads what is in the pipes by then. */
	private startDrain(settle: () => void): void {
		this.drainExtendsUntil = performance.now() + EXIT_DRAIN_EXTENDED_MS;
		this.drainHandle = setTimeout(() => setImmediate(settle), EXIT_DRAIN_GRACE_MS);
	}

	private emitData(chunk: Buffer, stream: OutputStream): void {
		if (this.options.drainWhileWriting === true && this.exitResult === null && this.drainHandle !== undefined) {
			if (performance.now() < this.drainExtendsUntil) this.drainHandle.refresh();
			else this.writesOnAtExit = true;
		}
		for (const handler of this.dataHandlers) handler(chunk, stream);
	}

	private settleExit(exit: PipeFallbackSessionExit): void {
		if (this.exitResult !== null) return;
		if (this.timeoutHandle) clearTimeout(this.timeoutHandle);
		if (this.drainHandle) clearTimeout(this.drainHandle);
		const state = this.windowsJob;
		if (state !== undefined) {
			if (state.pipeEndTimer) clearTimeout(state.pipeEndTimer);
			state.pipeEndTimer = undefined;
			(state.socket as (Duplex & { unref?: () => void }) | null)?.unref?.();
		}
		this.unrefSupervisor();
		this.leftover.arm(this.processGroupId);
		this.exitResult = exit;
		this.resolveExit?.(exit);
		for (const handler of this.exitHandlers) handler(exit);
		this.exitHandlers.clear();
	}
}

export function createPipeFallbackSession(options: PipeFallbackSessionOptions): PipeFallbackSession {
	return new PipeFallbackSession(options).start();
}
