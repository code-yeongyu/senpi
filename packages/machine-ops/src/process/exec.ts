import { MachineOpError } from "../errors.ts";
import type { ExecRequest, ExecResult, ExecShell, OpContext } from "../types.ts";
import { type ExecChildExit, runExecChild } from "./exec-child.ts";
import { IdentityOutputStream } from "./identity-output.ts";
import { preferExecChildAsOomVictim } from "./oom-score.ts";
import { newScopeToken, RUNTIME_ENV, SCOPE_ENV, type ScopeRegistry } from "./scopes.ts";

/** Variables the machine path passes through to a child; everything else is dropped. */
const CURATED_ENV_KEYS = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TERM",
	"TMPDIR",
	"TZ",
	"SystemRoot",
	"SYSTEMROOT",
	"ComSpec",
	"PATHEXT",
	"WINDIR",
	"TEMP",
	"TMP",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"ProgramData",
	"ProgramFiles",
] as const;

export function curatedEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of CURATED_ENV_KEYS) {
		const value = source[key];
		if (value !== undefined) env[key] = value;
	}
	return env;
}

export function defaultShell(): ExecShell {
	if (process.platform === "win32") return { path: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c"] };
	return { path: "/bin/sh", args: ["-c"] };
}

/** Collects at most `cap` bytes of a stream; the rest is counted and dropped. */
class CappedBuffer {
	private readonly chunks: Buffer[] = [];
	private size = 0;
	private readonly cap: number;
	truncated = false;
	constructor(cap: number) {
		this.cap = cap;
	}
	push(chunk: Buffer): void {
		const room = this.cap - this.size;
		if (room <= 0) {
			if (chunk.length > 0) this.truncated = true;
			return;
		}
		const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
		if (kept.length < chunk.length) this.truncated = true;
		this.chunks.push(kept);
		this.size += kept.length;
	}
	bytes(): Uint8Array {
		return Buffer.concat(this.chunks);
	}
}

export interface ExecDependencies {
	/** Absent: no scope token is recorded, nothing is written to disk and the child environment gets no entry. */
	readonly scopes: ScopeRegistry | undefined;
	readonly killTree: (pid: number) => void;
}

/**
 * Run one command in its own process group (with a scope token when a registry is configured), capped capture, a
 * timeout and abort. Abort and timeout kill the whole group and settle the result (`aborted` / `timedOut`) instead of
 * rejecting.
 */
export async function runExec(req: ExecRequest, ctx: OpContext, deps: ExecDependencies): Promise<ExecResult> {
	const timeoutMs = req.timeoutMs ?? ctx.limits.execTimeoutDefaultMs;
	if (!(timeoutMs > 0)) throw new MachineOpError("invalid_argument", "timeoutMs must be positive");
	const shell = req.shell ?? defaultShell();
	const scopes = deps.scopes;
	const token = scopes === undefined ? undefined : newScopeToken();
	if (scopes !== undefined && token !== undefined) {
		await scopes.record(token, { principal: ctx.principal.id, command: req.command.slice(0, 64) });
	}

	const env: Record<string, string | undefined> = {
		...(req.envMode === "exact" ? {} : curatedEnv()),
		...req.env,
	};
	if (token !== undefined) {
		env[SCOPE_ENV] = token;
		// A child of the runtime is a sweep target, never runtime itself.
		delete env[RUNTIME_ENV];
	}
	const { commandTransport = "argv" } = shell;
	Object.assign(env, shell.env);
	if (typeof commandTransport === "object") env[commandTransport.env] = req.command;
	const startedAtMs = Date.now();
	const started = performance.now();
	const stdout = new CappedBuffer(ctx.limits.execStdoutMaxBytes);
	const stderr = new CappedBuffer(ctx.limits.execStderrMaxBytes);
	const spawned: { pid?: number } = {};
	let timedOut = false;
	let aborted = false;
	let callbackError: { error: unknown } | undefined;
	const killed = new AbortController();
	const onData = (chunk: Buffer, stream: "stdout" | "stderr") => {
		(stream === "stdout" ? stdout : stderr).push(chunk);
		if (req.onOutput === undefined || callbackError !== undefined) return;
		try {
			req.onOutput(chunk, stream);
		} catch (error) {
			callbackError = { error };
			killed.abort();
		}
	};
	const redactors = { stdout: new IdentityOutputStream(), stderr: new IdentityOutputStream() };
	const onAbort = () => {
		aborted = true;
		killed.abort();
	};
	const timer = Number.isFinite(timeoutMs)
		? setTimeout(() => {
				timedOut = true;
				killed.abort();
			}, timeoutMs)
		: undefined;
	if (ctx.signal.aborted) onAbort();
	else ctx.signal.addEventListener("abort", onAbort, { once: true });

	let exit: ExecChildExit;
	try {
		exit = await runExecChild({
			command: shell.path,
			args: commandTransport === "argv" ? [...shell.args, req.command] : shell.args,
			cwd: req.cwd,
			env,
			input: commandTransport === "stdin" ? req.command : undefined,
			killed: killed.signal,
			killTree: deps.killTree,
			onSpawn: (childPid, endTree) => {
				spawned.pid = childPid;
				preferExecChildAsOomVictim(childPid);
				if (token !== undefined) scopes?.attach(token, childPid);
				req.onSpawn?.(childPid, endTree);
			},
			onExit: (childPid) => req.onExit?.(childPid),
			onData: (raw, stream) => {
				const clean = redactors[stream].pushBytes(raw);
				if (clean.length) onData(clean, stream);
			},
			onEnd: (stream) => {
				const tail = redactors[stream].finishBytes();
				if (tail.length) onData(tail, stream);
			},
		});
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		ctx.signal.removeEventListener("abort", onAbort);
		if (token !== undefined) await scopes?.release(token);
	}
	if (callbackError !== undefined) throw callbackError.error;
	return {
		pid: spawned.pid,
		exitCode: exit.exitCode,
		signal: exit.signal,
		...(exit.outputCut ? { outputCut: true } : {}),
		stdout: stdout.bytes(),
		stderr: stderr.bytes(),
		stdoutTruncated: stdout.truncated,
		stderrTruncated: stderr.truncated,
		timedOut,
		aborted,
		startedAtMs,
		durationMs: Math.round(performance.now() - started),
		scopeToken: token,
	};
}

/** POSIX: SIGKILL the group, falling back to the leader; Windows: terminate the process. */
export function defaultKillTree(pid: number): void {
	try {
		process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already dead.
		}
	}
}
