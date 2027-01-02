import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type ExecChildRequest, type JobSession, runExecChild } from "../src/process/exec-child.ts";

// senpi#9952: on Windows a command runs in a session that owns a job. When Windows refuses the job, the session starts
// the command a second time, and what was written to the first stdin is lost.
const session = {
	started: Promise.withResolvers<void>(),
	exited: Promise.withResolvers<Awaited<ReturnType<JobSession["waitExit"]>>>(),
	running: false,
	received: [] as string[],
	env: {} as Record<string, string | undefined>,
	ownership: { kind: "job" } as JobSession["windowsJobOwnership"],
	cleaned: Promise.withResolvers<undefined>(),
	waited: [] as number[],
	signals: [] as (string | undefined)[],
	endsOn: "any" as "any" | "SIGKILL" | "never",
	programsGone: Promise.withResolvers<void>(),
};
const openSession = async ({ env }: { env?: Record<string, string | undefined> }): Promise<JobSession> => {
	session.env = env ?? {};
	const receive = (what: string | Uint8Array) => {
		if (session.running) session.received.push(String(what));
		return { ok: true, note: "" } as const;
	};
	return {
		pid: 7,
		windowsJobOwnership: session.ownership,
		programsUnaccounted: (graceMs) => {
			session.waited.push(graceMs);
			return session.cleaned.promise;
		},
		outputCut: false,
		onData: () => () => {},
		onExit: (handler) => {
			void session.exited.promise.then(handler);
			return () => {};
		},
		whenProgramsGone: () => session.programsGone.promise,
		kill: (signal) => {
			session.signals.push(signal);
			if (session.endsOn !== "any" && session.endsOn !== signal) return { ok: true, note: "" };
			session.exited.resolve({ exitCode: 1, signal: null, timedOut: false });
			return { ok: true, note: "" };
		},
		write: receive,
		closeInput: () => receive("<end>"),
		whenStarted: () => session.started.promise,
		waitExit: () => session.exited.promise,
	};
};

const platform = Object.getOwnPropertyDescriptor(process, "platform");
beforeEach(() => {
	Object.assign(session, {
		started: Promise.withResolvers(),
		exited: Promise.withResolvers(),
		running: false,
		received: [],
		ownership: { kind: "job" },
		cleaned: Promise.withResolvers(),
		waited: [],
		signals: [],
		endsOn: "any",
		programsGone: Promise.withResolvers(),
	});
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
});
afterEach(() => {
	if (platform) Object.defineProperty(process, "platform", platform);
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

function request(over: Partial<ExecChildRequest> = {}): ExecChildRequest {
	return {
		command: "bash.exe",
		args: ["-s"],
		cwd: undefined,
		env: {},
		input: undefined,
		killed: new AbortController().signal,
		killTree: () => {},
		onSpawn: () => {},
		onExit: () => {},
		onData: () => {},
		onEnd: () => {},
		...over,
	};
}

it.each([
	["a command sent on stdin", "echo hi", ["echo hi", "<end>"]],
	["the end of an empty stdin", undefined, ["<end>"]],
])("gives the process that runs %s", async (_name, input, expected) => {
	const run = runExecChild(
		request({
			input,
			onSpawn: () => queueMicrotask(() => session.exited.resolve({ exitCode: 0, signal: null, timedOut: false })),
		}),
		openSession,
	);
	await vi.waitFor(() => expect(session.env).toBeDefined());
	session.running = true;
	session.started.resolve();
	expect(await run).toEqual({ exitCode: 0, signal: null });
	expect(session.received).toEqual(expected);
});

it("hands the owner of the command a way to end the whole job", async () => {
	session.started.resolve();
	const run = runExecChild(request({ onSpawn: (_pid, endTree) => endTree?.() }), openSession);
	expect(await run).toEqual({ exitCode: 1, signal: null });
});

it("removes what the request leaves out, and compares names as Windows does", async () => {
	vi.stubEnv("Senpi_9952_Given", "ours");
	vi.stubEnv("SENPI_9952_LEFT_OUT", "ours");
	session.started.resolve();
	session.exited.resolve({ exitCode: 0, signal: null, timedOut: false });
	await runExecChild(request({ env: { SENPI_9952_GIVEN: "theirs" } }), openSession);
	expect(session.env).toHaveProperty("SENPI_9952_LEFT_OUT", undefined);
	expect(session.env).toHaveProperty("SENPI_9952_GIVEN", "theirs");
	expect(session.env).not.toHaveProperty("Senpi_9952_Given");
});

// senpi#9483: the host's own tree kill lists the processes synchronously and held every session for up to 5 s.
it("ends a command without a job through its session, and answers once its programs are looked up", async () => {
	session.ownership = { kind: "fallback" };
	const killed = new AbortController();
	const killTree = vi.fn(() => session.exited.resolve({ exitCode: 1, signal: null, timedOut: false }));
	session.started.resolve();
	let isAnswered = false;
	const run = runExecChild(request({ killed: killed.signal, killTree, onSpawn: () => killed.abort() }), openSession);
	void run.then(() => (isAnswered = true));
	await session.exited.promise;
	await new Promise((resolve) => setImmediate(resolve));
	expect(isAnswered).toBe(false);
	session.cleaned.resolve(undefined);
	expect(await run).toEqual({ exitCode: 1, signal: null });
	expect(killTree).not.toHaveBeenCalled();
	// A shell that SIGKILL ends before its start time is read leaves its programs running, unfound.
	expect(session.signals).toEqual(["SIGTERM"]);
});

it("ends a command with a job at once", async () => {
	const killed = new AbortController();
	session.started.resolve();
	await runExecChild(request({ killed: killed.signal, onSpawn: () => killed.abort() }), openSession);
	expect(session.signals).toEqual(["SIGKILL"]);
});

it("forces a command without a job to end after 5 s, and leaves no timer", async () => {
	vi.useFakeTimers();
	Object.assign(session, { ownership: { kind: "fallback" }, endsOn: "never" });
	const killed = new AbortController();
	session.started.resolve();
	const run = runExecChild(request({ killed: killed.signal, onSpawn: () => killed.abort() }), openSession);
	await vi.advanceTimersByTimeAsync(4_999);
	expect(session.signals).toEqual(["SIGTERM"]);
	await vi.advanceTimersByTimeAsync(1);
	expect(await run).toEqual({ exitCode: null, signal: null });
	expect(session.signals).toEqual(["SIGTERM", "SIGKILL"]);
	expect(session.waited).toEqual([]);
	expect(vi.getTimerCount()).toBe(0);
});

it("waits for the programs of a command without a job only for what is left of the 5 s", async () => {
	vi.useFakeTimers();
	Object.assign(session, { ownership: { kind: "fallback" }, endsOn: "never" });
	const killed = new AbortController();
	session.started.resolve();
	const run = runExecChild(request({ killed: killed.signal, onSpawn: () => killed.abort() }), openSession);
	await vi.advanceTimersByTimeAsync(3_000);
	session.exited.resolve({ exitCode: 1, signal: null, timedOut: false });
	session.cleaned.resolve(undefined);
	expect(await run).toEqual({ exitCode: 1, signal: null });
	expect(session.waited).toEqual([2_000]);
});

it("leaves no timer when the caller aborts on the last output", async () => {
	vi.useFakeTimers();
	const killed = new AbortController();
	session.started.resolve();
	session.exited.resolve({ exitCode: 0, signal: null, timedOut: false });
	await runExecChild(request({ killed: killed.signal, onEnd: () => killed.abort() }), openSession);
	expect(vi.getTimerCount()).toBe(0);
});

// senpi#10133: whoever cleans up drops a command when it is told of its exit, and could not end what it left with `&`.
it("tells the exit of a command only once the programs it left have ended", async () => {
	const told: number[] = [];
	session.started.resolve();
	session.exited.resolve({ exitCode: 0, signal: null, timedOut: false });
	expect(await runExecChild(request({ onExit: (pid) => told.push(pid) }), openSession)).toEqual({
		exitCode: 0,
		signal: null,
	});
	expect(told).toEqual([]);
	session.programsGone.resolve();
	await vi.waitFor(() => expect(told).toEqual([7]));
});
