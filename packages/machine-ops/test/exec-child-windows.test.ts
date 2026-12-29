import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type ExecChildRequest, runExecChild } from "../src/process/exec-child.ts";

// senpi#9952: on Windows a command runs in a session that owns a job. When Windows refuses the job, the session starts
// the command a second time, and what was written to the first stdin is lost.
const session = {
	started: Promise.withResolvers<void>(),
	exited: Promise.withResolvers<{ exitCode: number; signal: null }>(),
	running: false,
	received: [] as string[],
	env: {} as Record<string, string | undefined>,
};
vi.mock("../src/process/pty.lazy.ts", () => ({
	loadPty: async () => ({
		createPipeFallbackSession: ({ env }: { env: Record<string, string | undefined> }) => {
			session.env = env;
			const receive = (what: string) => session.running && session.received.push(what);
			return {
				pid: 7,
				windowsJobOwnership: { kind: "job" },
				onData: () => () => {},
				onExit: () => () => {},
				kill: () => void session.exited.resolve({ exitCode: 1, signal: null }),
				write: receive,
				closeInput: () => receive("<end>"),
				whenStarted: () => session.started.promise,
				waitExit: () => session.exited.promise,
			};
		},
	}),
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform");
beforeEach(() => {
	Object.assign(session, {
		started: Promise.withResolvers(),
		exited: Promise.withResolvers(),
		running: false,
		received: [],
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
		request({ input, onSpawn: () => queueMicrotask(() => session.exited.resolve({ exitCode: 0, signal: null })) }),
	);
	await vi.waitFor(() => expect(session.env).toBeDefined());
	session.running = true;
	session.started.resolve();
	expect(await run).toEqual({ exitCode: 0, signal: null });
	expect(session.received).toEqual(expected);
});

it("hands the owner of the command a way to end the whole job", async () => {
	session.started.resolve();
	const run = runExecChild(request({ onSpawn: (_pid, endTree) => endTree?.() }));
	expect(await run).toEqual({ exitCode: 1, signal: null });
});

it("removes what the request leaves out, and compares names as Windows does", async () => {
	vi.stubEnv("Senpi_9952_Given", "ours");
	vi.stubEnv("SENPI_9952_LEFT_OUT", "ours");
	session.started.resolve();
	session.exited.resolve({ exitCode: 0, signal: null });
	await runExecChild(request({ env: { SENPI_9952_GIVEN: "theirs" } }));
	expect(session.env).toHaveProperty("SENPI_9952_LEFT_OUT", undefined);
	expect(session.env).toHaveProperty("SENPI_9952_GIVEN", "theirs");
	expect(session.env).not.toHaveProperty("Senpi_9952_Given");
});

it("leaves no timer when the caller aborts on the last output", async () => {
	vi.useFakeTimers();
	const killed = new AbortController();
	session.started.resolve();
	session.exited.resolve({ exitCode: 0, signal: null });
	await runExecChild(request({ killed: killed.signal, onEnd: () => killed.abort() }));
	expect(vi.getTimerCount()).toBe(0);
});
