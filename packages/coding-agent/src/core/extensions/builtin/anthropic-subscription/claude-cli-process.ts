import { type ChildProcess, spawn } from "node:child_process";
import { signalSpawnedChild } from "../../../../utils/child-signal.ts";
import { buildClaudeSignInEnvironment, claudeSignInArguments } from "./claude-cli-environment.ts";

/** One `claude auth *` invocation for a CLI-store account. */
export type ClaudeCliRun = {
	/** The executable the turn path resolves, so sign-in and turns use the same binary. */
	readonly executable: string;
	readonly configDir: string;
	readonly parentEnv?: NodeJS.ProcessEnv;
};

/** The arguments and environment of one invocation, ready before the child starts so its first event is never missed. */
export type ClaudeCliLaunch = { readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv };

export async function prepareClaudeCli(
	run: ClaudeCliRun,
	args: readonly string[],
	browser?: string,
): Promise<ClaudeCliLaunch> {
	const parent = run.parentEnv ?? process.env;
	return {
		args: await claudeSignInArguments(parent, args),
		env: await buildClaudeSignInEnvironment(parent, {
			configDir: run.configDir,
			...(browser === undefined ? {} : { browser }),
		}),
	};
}

export function spawnClaudeCli(run: ClaudeCliRun, launch: ClaudeCliLaunch): ChildProcess {
	return spawn(run.executable, [...launch.args], {
		cwd: run.configDir,
		env: launch.env,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
}

/** SIGTERM now, SIGKILL after `graceMs` if the child is still running. */
export function stopClaudeCli(child: ChildProcess, graceMs: number): void {
	if (child.exitCode !== null || child.signalCode !== null) return;
	signalSpawnedChild(child, "SIGTERM");
	const escalate = setTimeout(() => signalSpawnedChild(child, "SIGKILL"), graceMs);
	escalate.unref?.();
	child.once("close", () => clearTimeout(escalate));
}

export type ClaudeCliExit = { readonly exitCode: number | null; readonly stdout: string };

const DEFAULT_SHORT_COMMAND_TIMEOUT_MS = 10_000;

/**
 * Runs a short command (`auth status`, `auth logout`) to exit, killing it at the deadline or when `signal` aborts
 * (both answer `undefined`). Never logs its output.
 */
export async function runClaudeCliToExit(
	run: ClaudeCliRun,
	args: readonly string[],
	timeoutMs: number = DEFAULT_SHORT_COMMAND_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<ClaudeCliExit | undefined> {
	const launch = await prepareClaudeCli(run, args);
	if (signal?.aborted) return undefined;
	return new Promise((resolve) => {
		const child = spawnClaudeCli(run, launch);
		child.stdin?.end();
		let stdout = "";
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr?.resume();
		const deadline = setTimeout(() => {
			signalSpawnedChild(child, "SIGKILL");
			resolve(undefined);
		}, timeoutMs);
		deadline.unref?.();
		const onAbort = (): void => {
			clearTimeout(deadline);
			signalSpawnedChild(child, "SIGKILL");
			resolve(undefined);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		child.once("error", () => {
			clearTimeout(deadline);
			signal?.removeEventListener("abort", onAbort);
			resolve(undefined);
		});
		child.once("close", (exitCode: number | null) => {
			clearTimeout(deadline);
			signal?.removeEventListener("abort", onAbort);
			resolve({ exitCode, stdout });
		});
	});
}
