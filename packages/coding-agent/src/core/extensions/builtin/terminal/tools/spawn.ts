import { randomBytes } from "node:crypto";
import { shellInvocation } from "@earendil-works/pi-agent-core/node";
import { getAgentDir } from "../../../../../config.ts";
import { getShellConfig } from "../../../../../utils/shell.ts";
import { commandForShell } from "../../../../tools/windows-nul-redirect.ts";
import { createSessionLogger } from "../../../../session-log.ts";
import { attestSessionSpawn } from "../../../../session-spawn-attestation.ts";
import type { CreatedTerminalSession } from "../manager.ts";
import { stopWarning } from "../stop-result.ts";
import type { TerminalExitView, TerminalToolContext } from "./context.ts";

export const COMMAND_ABORTED = "Command aborted";

export interface SpawnRequest {
	readonly command: string;
	readonly foreground?: boolean;
	readonly cols: number;
	readonly rows: number;
	/** Kill deadline in ms for foreground runs; omit for background sessions. */
	readonly timeoutMs?: number;
	/** Working directory override (execute-time `ctx.cwd`); falls back to the tool context cwd. */
	readonly cwd?: string;
	/** Environment overrides merged over `ctx.getEnv()` (foreground non-interactive env). */
	readonly envOverrides?: Readonly<Record<string, string>>;
	/** The session the command runs for; its pid is attested to that session (senpi#6972). */
	readonly sessionId?: string;
	/** Aborted before the shell is known, the command is not started. After that the caller ends the session. */
	readonly signal?: AbortSignal;
}

/**
 * Inside the PTY: wait for the go-line, then exec, so the real command keeps the PTY's pid and group. The terminal's
 * echo settings are left alone: the go-line's echo can only lead the output, where `GoLineEchoFilter` drops it.
 */
const PTY_GO_SHIM = 'IFS= read -r _go || exit 127; exec "$0" "$@"';

/**
 * Resolve the configured shell (honoring `SENPI_GIT_BASH_PATH` + shell kind) and spawn a
 * terminal session that runs `command` through it. For stdin-transport shells (legacy WSL
 * bash `-s`) the command is written to the PTY after start; for Git Bash it rides in the environment, else in argv.
 *
 * A command attested to a session, or launched behind the tool child's barrier, starts gated: the PTY runs the go-line
 * shim, the session-spawn record is written and the barrier admits the launch, and only then is the go-line written
 * (senpi#7120: a command that proves its session the moment it starts must find its record). The go-line is a random
 * token, so its echo, which a native PTY emits ahead of anything the command prints, is recognised
 * and dropped from the output (`goLine`).
 */
export async function spawnCommandSession(
	ctx: TerminalToolContext,
	request: SpawnRequest,
): Promise<CreatedTerminalSession> {
	const shell = await getShellConfig(ctx.shellPath);
	const command = await commandForShell(
		request.command,
		() => process.platform,
		() => shell,
	);
	// The first look at a new shell takes seconds; a command stopped meanwhile must not start.
	if (request.signal?.aborted) throw new Error(COMMAND_ABORTED);
	const { args, env: commandEnv, stdin } = shellInvocation(shell, command);

	// A session-spawn record can be written only where `readKernelProcessIdentity` reads a pid, so only there does the
	// command wait for one.
	const attesting = process.platform === "linux" || process.platform === "darwin";
	const gated = ctx.launchBarrier !== undefined || (request.sessionId !== undefined && attesting);
	const goLine = gated ? `~senpi-go-${randomBytes(8).toString("hex")}` : undefined;
	let created: CreatedTerminalSession;
	try {
		created = await ctx.manager.create(shell.shell, {
			command: gated ? "/bin/sh" : shell.shell,
			args: gated ? ["-c", PTY_GO_SHIM, shell.shell, ...args] : args,
			cwd: request.cwd ?? ctx.cwd,
			env: { ...ctx.getEnv(), ...request.envOverrides, ...commandEnv } as Record<string, string | undefined>,
			cols: request.cols,
			rows: request.rows,
			timeoutMs: request.timeoutMs,
			requestedCommand: request.command,
			redactSecretsInOutput: ctx.redactSecretsInOutput,
			...(shell.failureHint === undefined ? {} : { failureHint: shell.failureHint }),
			...(goLine === undefined ? {} : { goLine }),
			onTreeKillFallback: ({ pid, signal }) =>
				(ctx.sessionLogger ?? createSessionLogger(getAgentDir())).warn("bash_tree_kill_snapshot_unavailable", {
					pid,
					signal,
				}),
		});
	} catch (error) {
		// A create failure means the shell itself could not start; name the way out when the resolver had one.
		if (shell.failureHint !== undefined && error instanceof Error && !error.message.includes(shell.failureHint)) {
			throw new Error(`${error.message}\n${shell.failureHint}`, { cause: error });
		}
		throw error;
	}

	const session = created.runtime.session;
	const ownership = session.windowsJobOwnership;
	if (ownership?.kind === "fallback" && ownership.reason !== undefined) {
		(ctx.sessionLogger ?? createSessionLogger(getAgentDir())).warn("bash_windows_job_fallback", {
			reason: ownership.reason,
			command: request.command,
		});
	}
	if (request.sessionId !== undefined && session.pid !== undefined) {
		const attestation = attestSessionSpawn(request.sessionId, session.pid, {
			foreground:
				request.foreground && session.processGroupId === session.pid ? { command: request.command } : undefined,
		});
		session.onExit(() => void attestation.release());
		await attestation.recorded;
	}
	if (goLine !== undefined) {
		try {
			await ctx.launchBarrier?.admit({
				pid: session.pid,
				onExit: (listener) => session.onExit(() => listener(session.exitResult?.exitCode ?? null)),
			});
		} catch (error) {
			// The command never ran: its gated shim is stopped with the refusal (the exited entry stays listed until swept).
			const warning = stopWarning(await ctx.manager.stop(created.id));
			if (warning === undefined) throw error;
			const refusal = error instanceof Error ? error.message : String(error);
			throw new Error(`${refusal}: ${warning}`, { cause: error });
		}
		session.write(`${goLine}\n`);
	}
	if (stdin !== undefined) {
		session.write(`${stdin}\n`);
	}
	return created;
}

/** Snapshot the human-facing exit status of a finished session. */
export function describeExit(runtime: Pick<TerminalExitView, "exitResult">): string | null {
	const exit = runtime.exitResult;
	if (!exit) return null;
	// Its shell could not be started, or senpi cannot tell whether it was: never an ordinary exit.
	if (exit.error) return "start_error";
	if (exit.timedOut) return "timed_out";
	if (exit.cancelled) return "killed";
	if (exit.exitCode === 0) return "completed";
	if (exit.exitCode !== null) return `exited_${exit.exitCode}`;
	if (exit.signal) return `signal_${exit.signal}`;
	return "exited";
}

/** The same with what a report adds to it: why the start failed, or the exit code. */
export function describeExitInFull(runtime: Pick<TerminalExitView, "exitResult">): string {
	const status = describeExit(runtime) ?? "exited";
	const exit = runtime.exitResult;
	if (exit?.error) return `${status}: ${exit.error.message}`;
	return exit?.exitCode == null ? status : `${status} (exit code ${exit.exitCode})`;
}
