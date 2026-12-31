import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeWindowsJobStart } from "../runtime/windows-job-supervisor.mjs";
import { createPipeFallbackSession, type PipeFallbackSession } from "../src/pipe-fallback.ts";
import {
	rememberWindowsJobSupervisorFailure,
	windowsJobSupervisorFailure,
	type WindowsJobSupervisor,
} from "../src/windows-job-supervisor.ts";

class ControlDuplex extends Duplex {
	readonly written: Buffer[] = [];

	override _read(): void {}
	override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
		this.written.push(Buffer.from(chunk));
		callback();
	}

	send(event: unknown): void {
		this.push(Buffer.from(`${JSON.stringify(event)}\n`, "utf8"));
	}

	finish(): void {
		this.push(null);
	}

	startText(): string {
		const all = Buffer.concat(this.written);
		if (all.length < 4) return "";
		const length = all.readUInt32LE(0);
		return all.subarray(4, 4 + length).toString("utf8");
	}
}

class FakeStream extends EventEmitter {
	unrefCalls = 0;
	unref(): void {
		this.unrefCalls += 1;
	}
}

class FakeSupervisor extends EventEmitter {
	readonly pid = 4242;
	readonly stdin = null;
	readonly stdout = new FakeStream();
	readonly stderr = new FakeStream();
	unrefCalls = 0;
	ignoreKill = false;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	readonly killSignals: Array<NodeJS.Signals | number | undefined> = [];

	unref(): void {
		this.unrefCalls += 1;
	}

	readonly kill = (signal?: NodeJS.Signals | number): boolean => {
		this.killSignals.push(signal);
		if (this.ignoreKill) return true;
		this.exitCode = 1;
		queueMicrotask(() => {
			this.emit("exit", 1, null);
			this.emit("close", 1, null);
		});
		return true;
	};

	exit(code: number): void {
		this.exitCode = code;
		queueMicrotask(() => {
			this.emit("exit", code, null);
			this.emit("close", code, null);
		});
	}
}

class FakeShell extends EventEmitter {
	readonly stdout = new FakeStream();
	readonly stderr = new FakeStream();
	readonly stdin = null;
	readonly pid: number;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;

	constructor(pid: number) {
		super();
		this.pid = pid;
	}

	readonly kill = (signal: NodeJS.Signals): boolean => {
		this.signalCode = signal;
		queueMicrotask(() => {
			this.emit("exit", null, signal);
			this.emit("close", null, signal);
		});
		return true;
	};
}

interface Harness {
	readonly session: PipeFallbackSession;
	readonly child: FakeSupervisor;
	readonly control: ControlDuplex;
	readonly spawnCall: {
		readonly command: string;
		readonly args: readonly string[];
		readonly env: Record<string, string>;
	};
	readonly secret: string;
	readonly supervisorPath: string;
}

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
let supervisorCounter = 0;

function within<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`not settled in ${ms} ms`)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

function installHarness(
	options: {
		readonly supervisor?: WindowsJobSupervisor | null;
		readonly supervisorPath?: string;
		readonly command?: string;
		readonly args?: readonly string[];
		readonly cwd?: string;
		readonly env?: Record<string, string | undefined>;
		readonly drainWhileWriting?: boolean;
		readonly openControl?: (
			pipeName: string,
			secret: string,
		) => {
			readonly path: string;
			readonly connected: Promise<Duplex>;
			close?(): void;
		};
	} = {},
): Harness {
	const child = new FakeSupervisor();
	const control = new ControlDuplex();
	const supervisorPath = options.supervisorPath ?? `C:\\Bun\\bun-${++supervisorCounter}.exe`;
	let secret = "";
	let spawnCall: Harness["spawnCall"] | undefined;
	vi.spyOn(childProcess, "spawn").mockImplementation(((
		command: string,
		args: readonly string[],
		spawnOptions: { env?: Record<string, string> },
	) => {
		spawnCall = { command, args: [...args], env: { ...(spawnOptions.env ?? {}) } };
		return child as unknown as childProcess.ChildProcess;
	}) as unknown as typeof childProcess.spawn);
	syncBuiltinESMExports();
	const session = createPipeFallbackSession({
		command: options.command ?? "C:\\shell\\bash.exe",
		args: options.args ?? ["-c", "echo hi"],
		cwd: options.cwd ?? "C:\\work",
		env: options.env ?? {},
		drainWhileWriting: options.drainWhileWriting,
		windowsJobSupervisor:
			options.supervisor === undefined ? { kind: "bun", path: supervisorPath } : options.supervisor,
		openWindowsJobControl:
			options.openControl ??
			((pipeName, offeredSecret) => {
				secret = offeredSecret;
				return { path: pipeName, connected: Promise.resolve(control), close: () => {} };
			}),
	});
	if (spawnCall === undefined) throw new Error("the supervisor was not spawned");
	return { session, child, control, spawnCall, secret, supervisorPath };
}

function mockExecFile(): void {
	vi.spyOn(childProcess, "execFile").mockImplementation(((
		_file: string,
		_args: readonly string[],
		_options: unknown,
		done: (error: Error | null, stdout: string, stderr: string) => void,
	) => {
		queueMicrotask(() => done(null, "200", ""));
		return {} as childProcess.ChildProcess;
	}) as unknown as typeof childProcess.execFile);
	syncBuiltinESMExports();
}

beforeEach(() => {
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
});

afterEach(() => {
	if (platformDescriptor !== undefined) Object.defineProperty(process, "platform", platformDescriptor);
	vi.restoreAllMocks();
	syncBuiltinESMExports();
});

describe("pipe fallback with the Windows job supervisor", () => {
	it("starts the supervisor, sends command, args, cwd and environment over the control pipe, and exposes ownership", async () => {
		const { session, control, spawnCall, secret, supervisorPath } = installHarness({
			env: { FOO: "bar", BUN_OPTIONS: "--smol", USER_KEY: "secret-value" },
			cwd: "C:\\work dir",
		});
		await settle();

		expect(session.windowsJobOwnership).toEqual({ kind: "job" });
		expect(session.stopLookupMs).toBeUndefined();
		expect(spawnCall.command).toBe(supervisorPath);
		expect(spawnCall.args.slice(0, 2)).toEqual(["--no-env-file", "--no-install"]);
		expect(spawnCall.args[2]).toMatch(/windows-job-supervisor\.mjs$/);
		expect(spawnCall.args[3]).toMatch(/^\\\\\.\\pipe\\senpi-job-/);
		expect(spawnCall.env.SENPI_JOB_SECRET).toBe(secret);
		expect(spawnCall.env.BUN_OPTIONS).toBeUndefined();

		const start = decodeWindowsJobStart(control.startText());
		expect(start.command).toBe("C:\\shell\\bash.exe");
		expect(start.args).toEqual(["-c", "echo hi"]);
		expect(start.cwd).toBe(resolve("C:\\work dir"));
		expect(start.parentPid).toBe(process.pid);
		expect(start.pipe).toBe(spawnCall.args[3]);
		expect(start.env.FOO).toBe("bar");
		expect(start.env.USER_KEY).toBe("secret-value");
		expect(start.env.BUN_OPTIONS).toBe("--smol");

		control.send({ event: "started", pid: 900 });
		control.send({ event: "exit", code: 7 });
		const exit = await session.waitExit();
		expect(exit).toMatchObject({ exitCode: 7, timedOut: false });
		expect(exit.error).toBeUndefined();
	});

	it("settles on close after exit without waiting for the 250 ms drain timer", async () => {
		vi.useFakeTimers();
		try {
			const { session, control, child } = installHarness();
			await vi.advanceTimersByTimeAsync(0);
			control.send({ event: "started", pid: 900 });
			control.send({ event: "exit", code: 4 });
			await vi.advanceTimersByTimeAsync(0);
			child.emit("close", 0, null);
			let exit: unknown;
			void session.waitExit().then((value) => {
				exit = value;
			});
			await vi.advanceTimersByTimeAsync(0);
			expect(exit).toMatchObject({ exitCode: 4 });
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	// senpi#10129: the supervisor stays while its job still has a member, and every Git Bash command waited 250 ms for it.
	it("settles once the shell exited and its output ended, however long the supervisor stays", async () => {
		const { session, child, control } = installHarness();
		await settle();
		control.send({ event: "started", pid: 100 });
		await settle();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			let isSettled = false;
			void session.waitExit().then(() => (isSettled = true));
			control.send({ event: "exit", code: 3 });
			await settle();
			expect(isSettled).toBe(false);
			child.stdout.emit("data", Buffer.from("last"));
			child.stdout.emit("end");
			await settle();
			expect(isSettled).toBe(false);
			child.stderr.emit("end");
			await settle();
			expect(isSettled).toBe(true);
			expect(await session.waitExit()).toMatchObject({ exitCode: 3, signal: null });
			expect(session.outputCut).toBe(false);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("settles within a second beside a program that never stops printing, and knows when that has ended (senpi#10202)", async () => {
		const { session, child, control } = installHarness({ drainWhileWriting: true });
		await settle();
		control.send({ event: "started", pid: 100 });
		await settle();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
		try {
			control.send({ event: "exit", code: 7 });
			await settle();
			setInterval(() => child.stdout.emit("data", Buffer.from("tick")), 50);
			vi.advanceTimersByTime(1_000);
			await settle();
			await settle();
			expect(session.leftoverAlive()).toBe(true);
			expect(await session.waitExit()).toMatchObject({ exitCode: 7 });
			expect(session.outputCut).toBe(true);
			let isGone = false;
			void session.whenProgramsGone().then(() => (isGone = true));
			await settle();
			expect(isGone).toBe(false);
			control.send({ event: "emptied" });
			await settle();
			await settle();
			expect(isGone).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("reports the shell pid from the started event, not the supervisor's", async () => {
		const { session, control, child } = installHarness();
		await settle();
		expect(session.pid).toBe(4242);
		const started = session.whenStarted();
		control.send({ event: "started", pid: 900 });
		await started;
		expect(session.pid).toBe(900);
		expect(child.pid).toBe(4242);
	});

	it("unrefs the supervisor and its streams once the shell exited, so a leftover does not hold the host open", async () => {
		const { session, control, child } = installHarness();
		await settle();
		control.send({ event: "started", pid: 900 });
		control.send({ event: "exit", code: 0 });
		await session.waitExit();
		expect(session.leftoverAlive()).toBe(true);
		expect(child.unrefCalls).toBeGreaterThanOrEqual(1);
		expect(child.stdout.unrefCalls).toBeGreaterThanOrEqual(1);
		expect(child.stderr.unrefCalls).toBeGreaterThanOrEqual(1);
	});

	it("keeps what a shell that exited on its own started until a stop, then ends it through the job", async () => {
		const { session, control, child } = installHarness();
		await settle();
		control.send({ event: "started", pid: 900 });
		control.send({ event: "exit", code: 0 });
		await session.waitExit();

		expect(session.leftoverAlive()).toBe(true);
		expect(await session.waitLeftoverGone(5)).toBe(false);

		const killed = session.kill("SIGTERM");
		expect(killed).toMatchObject({ ok: true });
		expect(child.killSignals).toEqual(["SIGTERM"]);
		await settle();
		expect(await session.waitLeftoverGone(100)).toBe(true);
		expect(session.leftoverAlive()).toBe(false);
	});

	it("reports doubt after the kill's grace when a leftover's supervisor survives and its job never empties", async () => {
		const { session, control, child } = installHarness();
		child.ignoreKill = true;
		await settle();
		control.send({ event: "started", pid: 900 });
		control.send({ event: "exit", code: 0 });
		await session.waitExit();
		expect(session.leftoverAlive()).toBe(true);

		session.kill("SIGTERM");
		session.kill("SIGKILL");
		const reason = await session.programsUnaccounted(50);

		expect(reason).toContain("still in the Windows job");
		expect(session.leftoverAlive()).toBe(true);
	});

	it("says the leftover is gone when the job empties by itself", async () => {
		const { session, control } = installHarness();
		await settle();
		control.send({ event: "started", pid: 900 });
		control.send({ event: "exit", code: 3 });
		await session.waitExit();
		expect(session.leftoverAlive()).toBe(true);
		control.send({ event: "emptied" });
		await settle();
		expect(await session.waitLeftoverGone(10)).toBe(true);
		expect(session.leftoverAlive()).toBe(false);
	});

	it("ends a running shell by ending the supervisor, whose job closes with it", async () => {
		const { session, control, child } = installHarness();
		await settle();
		control.send({ event: "started", pid: 900 });

		expect(session.kill("SIGTERM")).toMatchObject({ ok: true });
		expect(child.killSignals).toEqual(["SIGTERM"]);
		const exit = await session.waitExit();
		expect(exit.error).toBeUndefined();
		expect(exit.exitCode).toBe(1);
	});

	it("treats a kill before started as an ordinary killed exit, not a spawn error", async () => {
		const { session, child } = installHarness();
		expect(session.kill("SIGTERM")).toMatchObject({ ok: true });
		const exit = await session.waitExit();
		expect(exit.error).toBeUndefined();
		expect(exit.exitCode).toBe(1);
		expect(child.killSignals).toEqual(["SIGTERM"]);
	});

	it("falls back to a direct shell when the supervisor fails before starting it, and remembers the failure", async () => {
		mockExecFile();
		const supervisor: WindowsJobSupervisor = { kind: "bun", path: "C:\\Bun\\cached-failure.exe" };
		const supervisorChild = new FakeSupervisor();
		const control = new ControlDuplex();
		const directChild = new FakeShell(5151);
		const commands: string[] = [];
		vi.spyOn(childProcess, "spawn").mockImplementation(((
			command: string,
			_args: readonly string[],
			options: { env?: Record<string, string> },
		) => {
			commands.push(command);
			if (command === supervisor.path) return supervisorChild as unknown as childProcess.ChildProcess;
			expect(options.env).toBeDefined();
			return directChild as unknown as childProcess.ChildProcess;
		}) as unknown as typeof childProcess.spawn);
		syncBuiltinESMExports();

		const session = createPipeFallbackSession({
			command: "C:\\shell\\bash.exe",
			args: ["-c", "echo hi"],
			windowsJobSupervisor: supervisor,
			openWindowsJobControl: (pipeName) => ({
				path: pipeName,
				connected: Promise.resolve(control),
				close: () => {},
			}),
		});
		await settle();
		control.send({ event: "error", stage: "supervisor", message: "could not assign the supervisor to its job" });
		supervisorChild.exit(70);
		control.finish();
		await session.whenStarted();

		expect(session.windowsJobOwnership).toEqual({
			kind: "fallback",
			reason: "could not assign the supervisor to its job",
		});
		expect(session.pid).toBe(5151);
		expect(commands).toEqual([supervisor.path, "C:\\shell\\bash.exe"]);
		directChild.exitCode = 0;
		directChild.emit("close", 0, null);
		await session.waitExit();

		const second = createPipeFallbackSession({
			command: "C:\\shell\\bash.exe",
			args: ["-c", "echo again"],
			windowsJobSupervisor: supervisor,
		});
		await second.whenStarted();
		expect(second.windowsJobOwnership).toEqual({
			kind: "fallback",
			reason: "could not assign the supervisor to its job",
		});
		expect(commands.filter((command) => command === supervisor.path)).toHaveLength(1);
	});

	it("keeps a shell CreateProcess failure a spawn error instead of falling back", async () => {
		const { session, control, child } = installHarness();
		await settle();
		const message = "CreateProcessW failed (win32 error 2)";
		control.send({ event: "error", stage: "shell", message, errno: "ENOENT" });
		child.exit(70);
		control.finish();
		const exit = await session.waitExit();
		expect(exit.error).toMatchObject({ code: "spawn_error", errno: "ENOENT" });
		expect(exit.error?.message).toContain("CreateProcessW failed");
		expect(exit.exitCode).toBeNull();
	});

	it("reports that the command may have started when the supervisor ends silently after the start message", async () => {
		const { session, control, child } = installHarness();
		await settle();
		child.exit(70);
		control.finish();
		const exit = await session.waitExit();
		expect(exit.error?.code).toBe("spawn_error");
		expect(exit.error?.message).toContain("the command may have started and was ended with its job");
		expect(exit.error?.message).not.toContain("Failed to spawn");
		expect(exit.exitCode).toBeNull();
		expect(session.windowsJobOwnership).toEqual({ kind: "job" });
	});

	it.each([
		["launched", { event: "error", stage: "launched", message: "the shell did not join its job object" }],
		["missing", { event: "error", message: "unclassified failure" }],
	])("treats a %s-stage error as may-have-started and never relaunches", async (_name, event) => {
		mockExecFile();
		const supervisorPath = `C:\\Bun\\launched-${++supervisorCounter}.exe`;
		const supervisorChild = new FakeSupervisor();
		const control = new ControlDuplex();
		let shellLaunches = 0;
		vi.spyOn(childProcess, "spawn").mockImplementation(((file: string, _args: readonly string[]) => {
			if (file === supervisorPath) return supervisorChild as unknown as childProcess.ChildProcess;
			shellLaunches += 1;
			return new FakeShell(9400 + shellLaunches) as unknown as childProcess.ChildProcess;
		}) as unknown as typeof childProcess.spawn);
		syncBuiltinESMExports();
		const session = createPipeFallbackSession({
			command: "C:\\shell\\bash.exe",
			args: ["-c", "echo once"],
			windowsJobSupervisor: { kind: "bun", path: supervisorPath },
			openWindowsJobControl: (pipeName) => ({
				path: pipeName,
				connected: Promise.resolve(control),
				close: () => {},
			}),
		});
		await settle();
		control.send(event);
		supervisorChild.exit(70);
		control.finish();
		const exit = await within(session.waitExit());
		expect(exit.error?.message).toContain("the command may have started and was ended with its job");
		expect(exit.error?.message).not.toContain("Failed to spawn");
		expect(shellLaunches).toBe(0);
	});

	it("closes the control pipe server when the supervisor throws after it was opened", async () => {
		mockExecFile();
		const supervisorPath = `C:\\Bun\\leak-${++supervisorCounter}.exe`;
		const directChild = new FakeShell(9500);
		const close = vi.fn();
		vi.spyOn(childProcess, "spawn").mockImplementation(((file: string) => {
			if (file === supervisorPath) throw new Error("spawn refused");
			return directChild as unknown as childProcess.ChildProcess;
		}) as unknown as typeof childProcess.spawn);
		syncBuiltinESMExports();
		const session = createPipeFallbackSession({
			command: "C:\\shell\\bash.exe",
			args: ["-c", "echo once"],
			windowsJobSupervisor: { kind: "bun", path: supervisorPath },
			openWindowsJobControl: (pipeName) => ({
				path: pipeName,
				connected: new Promise<Duplex>(() => {}),
				close,
			}),
		});
		await session.whenStarted();
		expect(close).toHaveBeenCalled();
		expect(session.windowsJobOwnership).toEqual({ kind: "fallback", reason: "spawn refused" });
	});

	it("never runs the command twice when the supervisor may have launched the shell", async () => {
		const runCase = async (scenario: "killed-after-launch" | "started-lost" | "exit-before-started-read") => {
			mockExecFile();
			const supervisorPath = `C:\\Bun\\once-${++supervisorCounter}.exe`;
			const supervisorChild = new FakeSupervisor();
			const control = new ControlDuplex();
			let shellLaunches = 0;
			let command: string | undefined;
			vi.spyOn(childProcess, "spawn").mockImplementation(((file: string, _args: readonly string[]) => {
				command = file;
				if (file === supervisorPath) return supervisorChild as unknown as childProcess.ChildProcess;
				shellLaunches += 1;
				return new FakeShell(9100 + shellLaunches) as unknown as childProcess.ChildProcess;
			}) as unknown as typeof childProcess.spawn);
			syncBuiltinESMExports();
			const session = createPipeFallbackSession({
				command: "C:\\shell\\bash.exe",
				args: ["-c", "echo once"],
				windowsJobSupervisor: { kind: "bun", path: supervisorPath },
				openWindowsJobControl: (pipeName) => ({
					path: pipeName,
					connected: Promise.resolve(control),
					close: () => {},
				}),
			});
			await settle();
			expect(command).toBe(supervisorPath);
			if (scenario === "killed-after-launch") {
				session.kill("SIGTERM");
				const exit = await session.waitExit();
				expect(exit.error).toBeUndefined();
				expect(exit.exitCode).toBe(1);
			} else if (scenario === "started-lost") {
				supervisorChild.exit(70);
				control.finish();
				const exit = await session.waitExit();
				expect(exit.error?.message).toContain("may have started and was ended with its job");
			} else {
				supervisorChild.exit(0);
				control.send({ event: "started", pid: 900 });
				control.finish();
				const exit = await session.waitExit();
				expect(exit.error).toBeUndefined();
				expect(exit.exitCode).toBe(0);
			}
			return shellLaunches;
		};
		for (const scenario of ["killed-after-launch", "started-lost", "exit-before-started-read"] as const) {
			expect(await runCase(scenario), scenario).toBe(0);
		}
	});

	it("falls back once when the supervisor never connects to the control pipe", async () => {
		mockExecFile();
		const supervisorPath = `C:\\Bun\\never-${++supervisorCounter}.exe`;
		const supervisorChild = new FakeSupervisor();
		let shellLaunches = 0;
		vi.spyOn(childProcess, "spawn").mockImplementation(((file: string, _args: readonly string[]) => {
			if (file === supervisorPath) return supervisorChild as unknown as childProcess.ChildProcess;
			shellLaunches += 1;
			return new FakeShell(9200 + shellLaunches) as unknown as childProcess.ChildProcess;
		}) as unknown as typeof childProcess.spawn);
		syncBuiltinESMExports();

		const session = createPipeFallbackSession({
			command: "C:\\shell\\bash.exe",
			args: ["-c", "echo once"],
			windowsJobSupervisor: { kind: "bun", path: supervisorPath },
			openWindowsJobControl: (pipeName) => ({
				path: pipeName,
				connected: new Promise<Duplex>(() => {}),
				close: () => {},
			}),
		});
		await settle();
		supervisorChild.exit(70);
		await session.whenStarted();
		expect(session.windowsJobOwnership).toEqual({
			kind: "fallback",
			reason: expect.stringContaining("before receiving the start message"),
		});
		expect(shellLaunches).toBe(1);
	});

	it("settles every order when the supervisor closes before the pipe is read to its end", async () => {
		const runOrder = async (scenario: "started-pending" | "shell-error-pending" | "killed-while-reading") => {
			mockExecFile();
			const supervisorPath = `C:\\Bun\\order-${++supervisorCounter}.exe`;
			const supervisorChild = new FakeSupervisor();
			const control = new ControlDuplex();
			let shellLaunches = 0;
			vi.spyOn(childProcess, "spawn").mockImplementation(((file: string, _args: readonly string[]) => {
				if (file === supervisorPath) return supervisorChild as unknown as childProcess.ChildProcess;
				shellLaunches += 1;
				return new FakeShell(9300 + shellLaunches) as unknown as childProcess.ChildProcess;
			}) as unknown as typeof childProcess.spawn);
			syncBuiltinESMExports();
			const session = createPipeFallbackSession({
				command: "C:\\shell\\bash.exe",
				args: ["-c", "echo once"],
				windowsJobSupervisor: { kind: "bun", path: supervisorPath },
				openWindowsJobControl: (pipeName) => ({
					path: pipeName,
					connected: Promise.resolve(control),
					close: () => {},
				}),
			});
			await settle();
			// The child's close is handled before the pending event and pipe end are read.
			supervisorChild.exitCode = 1;
			supervisorChild.signalCode = null;
			supervisorChild.emit("exit", 1, null);
			supervisorChild.emit("close", 1, null);
			if (scenario === "started-pending") {
				control.send({ event: "started", pid: 900 });
				control.finish();
				const exit = await within(session.waitExit());
				expect(exit.error).toBeUndefined();
				expect(exit.exitCode).toBe(1);
			} else if (scenario === "shell-error-pending") {
				control.send({ event: "error", stage: "shell", message: "CreateProcessW failed (win32 error 2)" });
				control.finish();
				const exit = await within(session.waitExit());
				expect(exit.error?.code).toBe("spawn_error");
				expect(exit.error?.message).toContain("CreateProcessW failed");
			} else {
				expect(session.kill("SIGTERM")).toMatchObject({ ok: true });
				control.finish();
				const exit = await within(session.waitExit());
				expect(exit.error).toBeUndefined();
				expect(exit.exitCode).toBe(1);
			}
			return shellLaunches;
		};
		for (const scenario of ["started-pending", "shell-error-pending", "killed-while-reading"] as const) {
			expect(await runOrder(scenario), scenario).toBe(0);
		}
	});

	it("settles a start-frame failure as a spawn error, ending the supervisor, closing the control and clearing the timer", async () => {
		vi.useFakeTimers();
		try {
			const supervisorPath = `C:\\Bun\\frame-${++supervisorCounter}.exe`;
			const supervisorChild = new FakeSupervisor();
			const directChild = new FakeShell(4141);
			const control = new ControlDuplex();
			const close = vi.fn();
			const spawns: string[] = [];
			vi.spyOn(childProcess, "spawn").mockImplementation(((command: string) => {
				spawns.push(command);
				if (command === supervisorPath) return supervisorChild as unknown as childProcess.ChildProcess;
				queueMicrotask(() => directChild.emit("close", 0, null));
				return directChild as unknown as childProcess.ChildProcess;
			}) as unknown as typeof childProcess.spawn);
			syncBuiltinESMExports();
			const supervisor: WindowsJobSupervisor = { kind: "bun", path: supervisorPath };
			const session = createPipeFallbackSession({
				command: "C:\\shell\\bash.exe",
				args: ["-c", "echo hi"],
				cwd: 42 as unknown as string,
				timeoutMs: 60_000,
				windowsJobSupervisor: supervisor,
				openWindowsJobControl: (pipeName) => ({ path: pipeName, connected: Promise.resolve(control), close }),
			});
			await vi.advanceTimersByTimeAsync(0);

			const exit = await session.waitExit();

			expect(exit.error?.code).toBe("spawn_error");
			expect(exit.error?.message).toContain('Failed to spawn pipe fallback command "C:\\shell\\bash.exe"');
			expect(spawns).toEqual([supervisorPath]);
			expect(supervisorChild.killSignals).toContain("SIGKILL");
			expect(close).toHaveBeenCalled();
			expect(control.destroyed).toBe(true);
			expect(windowsJobSupervisorFailure(supervisor)).toBeUndefined();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("falls back with a reason when starting the supervisor throws", async () => {
		mockExecFile();
		const directChild = new FakeShell(6161);
		vi.spyOn(childProcess, "spawn").mockImplementation((() => directChild) as unknown as typeof childProcess.spawn);
		syncBuiltinESMExports();
		const session = createPipeFallbackSession({
			command: "C:\\shell\\bash.exe",
			args: ["-c", "echo hi"],
			windowsJobSupervisor: { kind: "bun", path: "C:\\Bun\\throws.exe" },
			openWindowsJobControl: () => {
				throw new Error("no control pipe");
			},
		});
		await session.whenStarted();
		expect(session.windowsJobOwnership).toEqual({ kind: "fallback", reason: "no control pipe" });
		expect(session.pid).toBe(6161);
	});

	it("uses the unowned fallback when no supervisor is selected", async () => {
		mockExecFile();
		vi.spyOn(childProcess, "spawn").mockImplementation(
			(() => new FakeShell(7171)) as unknown as typeof childProcess.spawn,
		);
		syncBuiltinESMExports();

		const session = createPipeFallbackSession({
			command: "C:\\shell\\bash.exe",
			args: ["-c", "echo hi"],
			windowsJobSupervisor: null,
		});
		await settle();

		expect(session.windowsJobOwnership).toEqual({ kind: "fallback" });
		expect(session.stopLookupMs).toBeGreaterThan(0);
	});

	it("skips a supervisor already known to have failed in this process", async () => {
		mockExecFile();
		const supervisor: WindowsJobSupervisor = { kind: "bun", path: "C:\\Bun\\remembered.exe" };
		rememberWindowsJobSupervisorFailure(supervisor, "previous failure");
		const commands: string[] = [];
		vi.spyOn(childProcess, "spawn").mockImplementation(((command: string) => {
			commands.push(command);
			return new FakeShell(8181) as unknown as childProcess.ChildProcess;
		}) as unknown as typeof childProcess.spawn);
		syncBuiltinESMExports();
		const session = createPipeFallbackSession({
			command: "C:\\shell\\bash.exe",
			windowsJobSupervisor: supervisor,
		});
		await settle();
		expect(session.windowsJobOwnership).toEqual({ kind: "fallback", reason: "previous failure" });
		expect(commands).toEqual(["C:\\shell\\bash.exe"]);
	});
});
