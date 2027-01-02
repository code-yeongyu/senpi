import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import type { createPipeFallbackSession, PipeFallbackSession } from "@earendil-works/pi-pty";
import { loadPty } from "./pty.lazy.ts";
import { waitForChildProcess } from "./wait-child.ts";

const KILLED_EXIT_GRACE_MS = 5_000;

export interface ExecChildRequest {
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd: string | undefined;
	/** The child's whole environment. */
	readonly env: Readonly<Record<string, string | undefined>>;
	/** Sent on stdin; without it the child reads an empty stdin. */
	readonly input: string | undefined;
	/** Its abort ends the command and everything it started, and stops the wait for output. */
	readonly killed: AbortSignal;
	readonly killTree: (pid: number) => void;
	readonly onSpawn: (pid: number, endTree?: () => void) => void;
	readonly onExit: (pid: number) => void;
	readonly onData: (chunk: Buffer, stream: "stdout" | "stderr") => void;
	/** Nothing more of this stream arrives. */
	readonly onEnd: (stream: "stdout" | "stderr") => void;
}

export interface ExecChildExit {
	readonly exitCode: number | null;
	readonly signal: NodeJS.Signals | null;
	/** A program the command left running was still printing when the wait for output ended. */
	readonly outputCut?: true;
}

export type JobSession = Pick<
	PipeFallbackSession,
	| "pid"
	| "windowsJobOwnership"
	| "onData"
	| "onExit"
	| "kill"
	| "write"
	| "closeInput"
	| "whenStarted"
	| "waitExit"
	| "whenProgramsGone"
	| "outputCut"
	| "programsUnaccounted"
>;
type OpenSession = (options: Parameters<typeof createPipeFallbackSession>[0]) => Promise<JobSession>;

const openJobSession: OpenSession = async (options) => (await loadPty()).createPipeFallbackSession(options);

/**
 * Runs one command until it ended and its output paused.
 *
 * On Windows it runs in a Job Object. Git Bash starts programs whose parent exits at once, so a search by parent misses
 * them, and a timeout or an abort left them running (senpi#9952). The job holds them all.
 */
export function runExecChild(
	request: ExecChildRequest,
	openSession: OpenSession = openJobSession,
): Promise<ExecChildExit> {
	return process.platform === "win32" ? runInWindowsJob(request, openSession) : runInProcessGroup(request);
}

function whenKilled(killed: AbortSignal, action: () => void): void {
	if (killed.aborted) action();
	else killed.addEventListener("abort", action, { once: true });
}

async function runInProcessGroup(request: ExecChildRequest): Promise<ExecChildExit> {
	// The bundled shell stays for loops and pipes its command left with `&`, and says the status here then (senpi#10133).
	const asksToAnswer = request.env.SENPI_SHELL_ANSWER === "inherit";
	const child = spawn(request.command, [...request.args], {
		cwd: request.cwd,
		detached: true,
		env: asksToAnswer ? { ...request.env, SENPI_SHELL_ANSWER: "fd:3" } : request.env,
		stdio: [
			request.input === undefined ? "ignore" : "pipe",
			"pipe",
			"pipe",
			...(asksToAnswer ? (["pipe"] as const) : []),
		],
	});
	if (request.input !== undefined) {
		child.stdin?.on("error", () => {});
		child.stdin?.end(request.input);
	}
	const pid = child.pid;
	if (pid !== undefined) {
		request.onSpawn(pid);
		child.once("exit", () => request.onExit(pid));
		whenKilled(request.killed, () => request.killTree(pid));
	}
	const open = new Set<"stdout" | "stderr">(["stdout", "stderr"]);
	const end = (stream: "stdout" | "stderr") => {
		if (open.delete(stream)) request.onEnd(stream);
	};
	for (const stream of open) {
		child[stream]?.on("data", (chunk: Buffer) => request.onData(chunk, stream));
		child[stream]?.once("end", () => end(stream));
	}
	let outputCut = false;
	try {
		const exitCode = await waitForChildProcess(child, {
			signal: request.killed,
			answer: child.stdio[3] as Readable | undefined,
			onOutputCut: () => {
				outputCut = true;
			},
		});
		return { exitCode, signal: child.signalCode, ...(outputCut ? { outputCut } : {}) };
	} finally {
		// A program left running holds its pipe, which then never ends by itself.
		for (const stream of open) end(stream);
		// The kill grace released the wait while the child is still alive: it must not pin the event loop.
		if (child.exitCode === null && child.signalCode === null) child.unref();
	}
}

/** The session lays its environment over this process's own, so a name the request leaves out is removed there. */
function wholeEnvironment(env: ExecChildRequest["env"]): Record<string, string | undefined> {
	// Windows ignores the case of a name.
	const given = new Set(Object.keys(env).map((name) => name.toUpperCase()));
	const absent = Object.keys(process.env).filter((name) => !given.has(name.toUpperCase()));
	return { ...Object.fromEntries(absent.map((name) => [name, undefined])), ...env };
}

async function runInWindowsJob(request: ExecChildRequest, openSession: OpenSession): Promise<ExecChildExit> {
	const session = await openSession({
		command: request.command,
		args: request.args,
		cwd: request.cwd,
		env: wholeEnvironment(request.env),
		drainWhileWriting: true,
	});
	const stopData = session.onData(request.onData);
	let release: NodeJS.Timeout | undefined;
	let givenUpAt = Number.POSITIVE_INFINITY;
	const inJob = () => session.windowsJobOwnership?.kind === "job";
	const endSession = () => void session.kill("SIGKILL");
	const givenUp = new Promise<undefined>((resolve) => {
		whenKilled(request.killed, () => {
			givenUpAt = performance.now() + KILLED_EXIT_GRACE_MS;
			// Without a job (no Bun on this machine) the session looks its programs up, beside this thread. The host's own
			// tree kill lists them synchronously, which held every session for up to 5 s (senpi#9483). SIGKILL would end the
			// shell before its start time is read, and without that nothing it started can be found.
			if (inJob()) endSession();
			else session.kill("SIGTERM");
			release = setTimeout(() => {
				endSession();
				resolve(undefined);
			}, KILLED_EXIT_GRACE_MS);
		});
	});
	try {
		await Promise.race([session.whenStarted(), givenUp]);
		// Not before the start: when Windows refuses the job, the session starts the command again with a new stdin.
		if (request.input !== undefined) session.write(request.input);
		session.closeInput();
		const pid = session.pid;
		if (pid !== undefined) {
			request.onSpawn(pid, inJob() ? endSession : undefined);
			// The job stays until its last program ends, and whoever ends the tree has to reach these programs until then.
			session.onExit(() => void session.whenProgramsGone().then(() => request.onExit(pid)));
		}
		const exit = await Promise.race([session.waitExit(), givenUp]);
		if (exit !== undefined && request.killed.aborted && !inJob())
			await session.programsUnaccounted(givenUpAt - performance.now());
		if (exit?.error !== undefined) throw Object.assign(new Error(exit.error.message), { code: exit.error.errno });
		return {
			exitCode: exit?.exitCode ?? null,
			signal: exit?.signal ?? null,
			...(session.outputCut ? { outputCut: true } : {}),
		};
	} finally {
		stopData();
		request.onEnd("stdout");
		request.onEnd("stderr");
		// Last: a caller that fails on the final output aborts once more, which starts the timer again.
		clearTimeout(release);
	}
}
