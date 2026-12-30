import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import { TerminalManager } from "../../../src/core/extensions/builtin/terminal/manager.ts";
import {
	type MonitorEndedEvent,
	type MonitorEvent,
	MonitorRegistry,
} from "../../../src/core/extensions/builtin/terminal/monitor-registry.ts";
import { KILLED_SESSION_EXIT_GRACE_MS } from "../../../src/core/extensions/builtin/terminal/shared.ts";
import { createPtyBashTool } from "../../../src/core/extensions/builtin/terminal/tools/bash.ts";
import type {
	TerminalExitView,
	TerminalToolContext,
} from "../../../src/core/extensions/builtin/terminal/tools/context.ts";
import { createKillBashTool } from "../../../src/core/extensions/builtin/terminal/tools/kill-bash.ts";
import { createMonitorTool } from "../../../src/core/extensions/builtin/terminal/tools/monitor.ts";
import { spawnCommandSession } from "../../../src/core/extensions/builtin/terminal/tools/spawn.ts";
import { DEFAULT_SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS } from "../../../src/core/settings-manager.ts";

// senpi#9454: on the Windows pipe fallback a stop finds the programs of a session through PowerShell and ends them
// through taskkill. When that failed, kill_bash still answered a bare "Killed bash_1.".
// senpi#9474: the answer names the step that failed and its error or time limit.
// senpi#9691: a command that reached its timeout ended only the shell, and its result did not say so.

type Step = "identity" | "listing" | "taskkill";
type Outcome = "works" | "fails" | "cut off" | "exits 1" | "held";

/** Above Linux pid_max, so no pid here can name a real process. */
const FIRST_SHELL_PID = 2 ** 22 + 100;
const STOP_GRACE_MS = 8_500;
const FORCED_GRACE_MS = 1_000;

class FakeShell extends EventEmitter {
	readonly pid: number;
	readonly stdin = null;
	readonly stdout = null;
	readonly stderr = null;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;

	constructor(pid: number) {
		super();
		this.pid = pid;
	}

	get running(): boolean {
		return this.exitCode === null && this.signalCode === null;
	}

	/** Set for a shell that no signal ends. */
	survives = false;

	readonly kill = (signal: NodeJS.Signals): boolean => {
		if (this.survives) return false;
		this.signalCode = signal;
		queueMicrotask(() => this.emit("close", null, signal));
		return true;
	};

	exitByItself(): void {
		this.exitCode = 0;
		this.emit("close", 0, null);
	}
}

/** The three Windows programs and the shells, by process id; each shell started one program. */
class FakeWindowsHost {
	readonly shells: FakeShell[] = [];
	readonly shellStarted = Promise.withResolvers<void>();
	/** Why the next shells cannot be started. */
	startError: string | undefined;
	readonly outcomes: Record<Step, Outcome> = { identity: "works", listing: "works", taskkill: "works" };
	/** Switched off by policy: cscript.exe exits at once and PowerShell is asked instead. */
	scriptHostOff = false;
	/** How long PowerShell takes to answer; past its limit execFile stops it. */
	readonly delaysMs: Partial<Record<Step, number>> = {};
	readonly unidentifiedPids = new Set<number>();
	readonly endedPids: string[] = [];
	programName = "node.exe";
	readonly #held: (() => void)[] = [];

	/** Answers everything held so far. */
	release(): void {
		for (const answer of this.#held.splice(0)) answer();
	}

	shell(index = 0): FakeShell {
		const shell = this.shells[index];
		if (!shell) throw new Error(`no shell ${index} was started`);
		return shell;
	}

	#answer(outcome: Outcome, reply: () => void): void {
		if (outcome === "held") this.#held.push(reply);
		else queueMicrotask(reply);
	}

	readonly execFile = (
		file: string,
		args: readonly string[],
		options: { readonly timeout?: number },
		done: (error: Error | null, stdout: string, stderr: string) => void,
	): void => {
		const identified = /ProcessId=(\d+)/.exec(args.at(-1) ?? "")?.[1];
		const step = identified === undefined ? "listing" : "identity";
		const scriptHost = file.endsWith("cscript.exe");
		const delayMs = scriptHost ? undefined : this.delaysMs[step];
		const limitMs = options.timeout ?? Number.POSITIVE_INFINITY;
		const outcome = delayMs !== undefined && delayMs > limitMs ? "cut off" : this.outcomes[step];
		if (scriptHost && this.scriptHostOff) {
			queueMicrotask(() => done(Object.assign(new Error("Command failed"), { code: 1 }), "", "Switched off"));
			return;
		}
		const rows = [
			// Windows always lists other processes; without one the fake would list nothing after taskkill ends the program.
			"4 0 100 0 system",
			...this.shells
				.filter(({ pid }) => !this.endedPids.includes(String(pid + 1000)))
				.map(({ pid }) => `${pid + 1000} ${pid} 210 ${this.programName}`),
		].join("\r\n");
		const failed = outcome === "fails" || this.unidentifiedPids.has(Number(identified));
		const reply = () => {
			if (failed) done(new Error("query failed"), "", "");
			// What execFile reports for a child it stopped at its limit, and for one that exited with a code.
			else if (outcome === "cut off") done(Object.assign(new Error("Command failed"), { killed: true }), "", "");
			else if (outcome === "exits 1")
				done(Object.assign(new Error("Command failed"), { code: 1 }), "", "Denied\r\nat");
			else done(null, identified === undefined ? rows : "200", "");
		};
		if (delayMs === undefined) this.#answer(outcome, reply);
		else setTimeout(reply, Math.min(delayMs, limitMs));
	};

	readonly spawn = (file: string, args: readonly string[]): EventEmitter => {
		if (!file.endsWith("taskkill.exe")) {
			if (this.startError !== undefined) {
				const failed = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: () => false });
				const error = new Error(this.startError);
				queueMicrotask(() => {
					failed.emit("error", error);
					failed.emit("close", -4058, null);
				});
				return failed;
			}
			const shell = new FakeShell(FIRST_SHELL_PID + this.shells.length);
			this.shells.push(shell);
			this.shellStarted.resolve();
			return shell;
		}
		const taskkill = new EventEmitter();
		this.#answer(this.outcomes.taskkill, () => {
			taskkill.emit("spawn");
			if (this.outcomes.taskkill === "fails") {
				taskkill.emit("error", new Error("spawn taskkill.exe ENOENT"));
				return;
			}
			if (this.outcomes.taskkill !== "works") {
				taskkill.emit("exit", 1, null);
				taskkill.emit("close", 1, null);
				return;
			}
			// Like Windows: taskkill ends the named programs before it exits with 0, and a later listing no longer shows them.
			this.endedPids.push(...args.filter((arg) => /^\d+$/.test(arg)));
			taskkill.emit("exit", 0, null);
			taskkill.emit("close", 0, null);
		});
		return taskkill;
	};
}

const platform = Object.getOwnPropertyDescriptor(process, "platform");
let host: FakeWindowsHost;
let manager: TerminalManager;

beforeEach(() => {
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	vi.stubEnv("SENPI_PTY_FORCE_PIPE", "1");
	// cscript.exe is only started by its full path.
	const systemRoot = makeTempDir(join(tmpdir(), "senpi-9454-"));
	mkdirSync(join(systemRoot, "System32"));
	writeFileSync(join(systemRoot, "System32", "cscript.exe"), "");
	vi.stubEnv("SystemRoot", systemRoot);
	// These sessions run on a machine without Bun: with one, a job object owns the programs and nothing is looked up.
	vi.stubEnv("BUN_INSTALL", undefined);
	vi.stubEnv("USERPROFILE", systemRoot);
	vi.stubEnv("PATH", systemRoot);
	host = new FakeWindowsHost();
	vi.spyOn(childProcess, "execFile").mockImplementation(host.execFile as unknown as typeof childProcess.execFile);
	vi.spyOn(childProcess, "spawn").mockImplementation(host.spawn as unknown as typeof childProcess.spawn);
	syncBuiltinESMExports();
	manager = new TerminalManager({ readBootAtMs: async () => 0 });
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	if (platform) Object.defineProperty(process, "platform", platform);
});

/** Lets every answer that is already due arrive. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

const toolContext = (): TerminalToolContext => ({
	manager,
	cwd: "/",
	// Never started, but senpi refuses a shell path that does not exist, and Windows has no /bin/bash.
	shellPath: process.execPath,
	defaultCols: 80,
	defaultRows: 24,
	getEnv: () => ({}),
});

async function openSession(command: string): Promise<string> {
	const { id, runtime } = await spawnCommandSession(toolContext(), { command, cols: 80, rows: 24 });
	expect(runtime.backend).toBe("pipe-fallback");
	await settle();
	return id;
}

async function kill(input: { bash_id: string } | { all: true }): Promise<string> {
	const result = await createKillBashTool(toolContext()).execute("kill", input);
	return result.content.map((part) => part.text).join("\n");
}

function expectDoubt(text: string, shell: FakeShell, command: string, reason: string): void {
	expect(text).toContain("may still be running");
	expect(text).toContain(`(${reason})`);
	expect(text).toContain(`process id ${shell.pid}`);
	expect(text).toContain(command);
}

describe("kill_bash on the Windows pipe fallback (#9454)", () => {
	it("answers a bare Killed once every program it found was handed to taskkill", async () => {
		const id = await openSession("npm run dev");

		expect(await kill({ bash_id: id })).toBe(`Killed ${id}.`);

		expect(host.endedPids).toEqual([String(host.shell().pid + 1000)]);
		expect(host.shell().running).toBe(false);
	});

	it.each<[string, () => void, string]>([
		[
			"the shell's identity could not be read",
			() => void (host.outcomes.identity = "fails"),
			"reading the shell's start time failed: query failed; query failed",
		],
		[
			"reading the shell's identity reached its limit",
			() => void (host.outcomes.identity = "cut off"),
			"reading the shell's start time failed: cscript.exe was stopped at its 3000 ms limit; powershell.exe was stopped at its 15000 ms limit",
		],
		[
			"the process listing reached its limit",
			() => void (host.outcomes.listing = "cut off"),
			"listing the running programs failed: cscript.exe was stopped at its 3000 ms limit; powershell.exe was stopped at its 3000 ms limit",
		],
		[
			"the process listing exited with an error",
			() => void (host.outcomes.listing = "exits 1"),
			"listing the running programs failed: cscript.exe exited with code 1: Denied; powershell.exe exited with code 1: Denied",
		],
		[
			"taskkill did not start",
			() => void (host.outcomes.taskkill = "fails"),
			"starting taskkill.exe failed: spawn taskkill.exe ENOENT",
		],
		[
			"a listed program is protected",
			() => void (host.programName = "lsass.exe"),
			`listing the running programs failed: the list includes a process senpi must not end: lsass.exe (${FIRST_SHELL_PID + 1000})`,
		],
	])("says that programs may still run when %s", async (_case, arrange, reason) => {
		arrange();
		const id = await openSession("npm run dev");

		const text = await kill({ bash_id: id });

		expectDoubt(text, host.shell(), "npm run dev", reason);
		expect(text).toContain(id);
		expect(host.shell().running).toBe(false);
	});

	it("says that programs may still run when the shell had already ended", async () => {
		const id = await openSession("npm run dev");
		host.shell().exitByItself();
		await settle();

		const reason = "the shell ended before the stop, so nothing was looked up";
		expectDoubt(await kill({ bash_id: id }), host.shell(), "npm run dev", reason);
	});

	it("waits for the lookup of a shell that ends by itself during the stop", async () => {
		const id = await openSession("npm run dev");
		host.outcomes.listing = "held";
		let answered = false;
		const killed = kill({ bash_id: id }).finally(() => {
			answered = true;
		});
		await settle();
		host.shell().exitByItself();
		await settle();
		expect(answered).toBe(false);

		host.release();
		host.outcomes.listing = "works";

		expect(await killed).toBe(`Killed ${id}.`);
		expect(host.endedPids).toEqual([String(host.shell().pid + 1000)]);
	});

	// senpi#9474: the first PowerShell start on a Windows machine took over 8 s, longer than a stop can wait, and the
	// program kept running.
	it("ends the programs without waiting for PowerShell", async () => {
		host.delaysMs.identity = 60_000;
		host.delaysMs.listing = 60_000;
		const id = await openSession("npm run dev");

		expect(await kill({ bash_id: id })).toBe(`Killed ${id}.`);

		expect(host.endedPids).toEqual([String(host.shell().pid + 1000)]);
	});

	it("warns when a slow PowerShell and the confirming listing pass the stop's 8.5 s budget", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		host.scriptHostOff = true;
		host.delaysMs.identity = 6_500;
		host.delaysMs.listing = 1_500;
		const id = await openSession("npm run dev");
		const killed = kill({ bash_id: id });

		await vi.advanceTimersByTimeAsync(STOP_GRACE_MS);

		const reason = "listing the running programs was not finished when the stop's last wait (8500 ms) ended";
		expectDoubt(await killed, host.shell(), "npm run dev", reason);
		expect(host.endedPids).toEqual([String(host.shell().pid + 1000)]);
		expect(host.shell().running).toBe(false);
	});

	it("ends the programs through a slow PowerShell when the stop comes while a still slower start is being read", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		host.scriptHostOff = true;
		host.delaysMs.identity = 10_000;
		host.delaysMs.listing = 1_500;
		const id = await openSession("npm run dev");
		await vi.advanceTimersByTimeAsync(5_000);
		const killed = kill({ bash_id: id });

		await vi.advanceTimersByTimeAsync(10_000 + 2 * 1_500 - 5_000);

		expect(await killed).toBe(`Killed ${id}.`);
		expect(host.endedPids).toEqual([String(host.shell().pid + 1000)]);
		expect(host.shell().running).toBe(false);
	});

	it("ends the shell and answers within the two graces when no lookup ever answers", async () => {
		host.outcomes.identity = "held";
		const id = await openSession("npm run dev");
		vi.useFakeTimers();
		let answered = false;
		const killed = kill({ bash_id: id }).finally(() => {
			answered = true;
		});

		await vi.advanceTimersByTimeAsync(STOP_GRACE_MS - 1);
		expect(host.shell().running).toBe(true);
		await vi.advanceTimersByTimeAsync(1);
		expect(host.shell().running).toBe(false);
		await vi.advanceTimersByTimeAsync(FORCED_GRACE_MS);
		expect(answered).toBe(true);
		// A session that closes stops waiting then, and a stopping host exits: the shell must be ended before.
		expect(STOP_GRACE_MS + FORCED_GRACE_MS).toBeLessThan(DEFAULT_SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS);

		const reason = "reading the shell's start time was not finished when the stop's last wait (1000 ms) ended";
		expectDoubt(await killed, host.shell(), "npm run dev", reason);
	});

	it("does not count a session that survived the forced stop as killed when all are killed", async () => {
		await openSession("npm run good");
		const stuck = await openSession("npm run stuck");
		host.shell(1).survives = true;
		vi.useFakeTimers();

		const killed = kill({ all: true });
		await vi.advanceTimersByTimeAsync(STOP_GRACE_MS + FORCED_GRACE_MS);

		expect(await killed).toBe(
			`Killed 1 session(s).\n- ${stuck}: its shell (process id ${host.shell(1).pid}) did not report an exit after a forced stop.`,
		);
	});

	it("names only the live session it is unsure about when all are killed", async () => {
		await openSession("echo finished");
		host.shell(0).exitByItself();
		host.unidentifiedPids.add(FIRST_SHELL_PID + 2);
		await openSession("npm run good");
		const failed = await openSession("npm run failed");

		const [summary, ...doubts] = (await kill({ all: true })).split("\n");

		expect(summary).toBe("Killed 3 session(s).");
		expect(doubts).toHaveLength(1);
		expect(doubts[0]).toContain(failed);
		const reason = "reading the shell's start time failed: query failed; query failed";
		expectDoubt(doubts[0] ?? "", host.shell(2), "npm run failed", reason);
	});
});

describe("bash timeout on the Windows pipe fallback (#9691)", () => {
	const TIMEOUT_S = 2;

	/** Runs `npm run dev` until its timeout fires and every answer that is due then has arrived. */
	async function runPastTimeout(): Promise<{ text: () => string | undefined; done: Promise<string> }> {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		let text: string | undefined;
		const done = createPtyBashTool(toolContext())
			.execute("bash", { command: "npm run dev", timeout: TIMEOUT_S })
			.then((result) => {
				text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
				return text;
			});
		await host.shellStarted.promise;
		await settle();
		await vi.advanceTimersByTimeAsync(TIMEOUT_S * 1000);
		await settle();
		return { text: () => text, done };
	}

	it("ends the programs the command started and answers only that it timed out", async () => {
		const { done } = await runPastTimeout();

		expect(await done).toBe("Command timed out after 2 seconds");
		expect(host.endedPids).toEqual([String(host.shell().pid + 1000)]);
		expect(host.shell().running).toBe(false);
	});

	it("says that programs may still run when they could not be looked for", async () => {
		host.outcomes.listing = "fails";
		const { done } = await runPastTimeout();

		const text = await done;

		expect(text).toContain("Command timed out after 2 seconds");
		const reason = "listing the running programs failed: query failed; query failed";
		expectDoubt(text, host.shell(), "npm run dev", reason);
		expect(host.shell().running).toBe(false);
	});

	it("answers within its grace while the lookup still runs, and the stop goes on to end the shell", async () => {
		host.outcomes.identity = "held";
		const { text, done } = await runPastTimeout();
		await vi.advanceTimersByTimeAsync(KILLED_SESSION_EXIT_GRACE_MS - 1);
		expect(text()).toBeUndefined();

		await vi.advanceTimersByTimeAsync(1);

		expect(await done).toContain("Command timed out after 2 seconds");
		expect(await done).toContain("may still be running");
		expect(await done).toContain(`process id ${host.shell().pid}`);
		expect(host.shell().running).toBe(true);
		await vi.advanceTimersByTimeAsync(STOP_GRACE_MS);
		expect(host.shell().running).toBe(false);
	});
});

describe("the exit report of a background session on the Windows pipe fallback", () => {
	/** Starts `npm run dev` through the bash tool; `exited` is what its exit reports. */
	function start(input: { run_in_background: true } | { timeout: number }) {
		const exit = Promise.withResolvers<TerminalExitView>();
		const ctx = { ...toolContext(), onBackgroundExit: (_id: string, view: TerminalExitView) => exit.resolve(view) };
		const started = createPtyBashTool(ctx).execute("bash", { command: "npm run dev", ...input });
		return { started, exited: exit.promise };
	}

	it.each<[string, Outcome, string | undefined]>([
		["names what a kill could not end", "fails", "listing the running programs failed: query failed; query failed"],
		["has no warning after a kill that ended everything", "works", undefined],
	])("%s", async (_case, listing, reason) => {
		host.outcomes.listing = listing;
		const { started, exited } = start({ run_in_background: true });
		await started;
		await kill({ all: true });

		const { programsWarning } = await exited;

		if (reason === undefined) expect(programsWarning).toBeUndefined();
		else expectDoubt(programsWarning ?? "", host.shell(), "npm run dev", reason);
	});

	it("names what a timeout could not end after the command moved to the background", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		host.outcomes.listing = "fails";
		const { started, exited } = start({ timeout: 90 });
		await host.shellStarted.promise;
		await settle();
		await vi.advanceTimersByTimeAsync(60_000);
		expect((await started).details).toMatchObject({ auto_detached: true });
		await vi.advanceTimersByTimeAsync(30_000);

		const view = await exited;

		expect(view.exitResult?.timedOut).toBe(true);
		const reason = "listing the running programs failed: query failed; query failed";
		expectDoubt(view.programsWarning ?? "", host.shell(), "npm run dev", reason);
	});

	it("has no warning when the command ended by itself, although nothing was looked up", async () => {
		const { started, exited } = start({ run_in_background: true });
		await started;
		host.shell().exitByItself();

		expect((await exited).programsWarning).toBeUndefined();
	});
});

const LISTING_FAILED = "listing the running programs failed: query failed; query failed";

describe("an aborted bash command on the Windows pipe fallback", () => {
	/** Aborts `npm run dev` once its shell runs; every answer that is due by then has arrived. */
	async function abortRunning(): Promise<string> {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const controller = new AbortController();
		const done = createPtyBashTool(toolContext())
			.execute("bash", { command: "npm run dev" }, controller.signal)
			.then((result) => result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"));
		await host.shellStarted.promise;
		await settle();
		controller.abort();
		await settle();
		return done;
	}

	it("answers only that it was aborted once every program was handed to taskkill", async () => {
		expect(await abortRunning()).toBe("Command aborted");
		expect(host.endedPids).toEqual([String(host.shell().pid + 1000)]);
	});

	it("says that programs may still run when they could not be looked for", async () => {
		host.outcomes.listing = "fails";

		const text = await abortRunning();

		expect(text).toContain("Command aborted");
		expectDoubt(text, host.shell(), "npm run dev", LISTING_FAILED);
	});
});

describe("a monitor on the Windows pipe fallback", () => {
	const DEADLINE_MS = 60_000;

	async function startMonitor() {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const events: MonitorEvent[] = [];
		const ended: MonitorEndedEvent[] = [];
		const monitorRegistry = new MonitorRegistry((event) => events.push(event), {
			onEnded: (event) => ended.push(event),
		});
		const started = await createMonitorTool({ ...toolContext(), monitorRegistry }).execute("monitor", {
			description: "ci watch",
			command: "npm run watch",
			timeout_ms: DEADLINE_MS,
		});
		expect(started.isError).toBeFalsy();
		await settle();
		const summaries = () => events.flatMap((event) => (event.type === "summary" ? [event.summary] : []));
		return { monitorRegistry, ended, summaries };
	}

	async function passDeadline(): Promise<void> {
		await vi.advanceTimersByTimeAsync(DEADLINE_MS);
		await settle();
	}

	it("says only that it was killed at its deadline once every program was handed to taskkill", async () => {
		const { summaries } = await startMonitor();

		await passDeadline();

		expect(summaries()).toEqual(["watcher killed at deadline (timed_out)"]);
		expect(host.endedPids).toEqual([String(host.shell().pid + 1000)]);
	});

	it("names what its deadline could not end", async () => {
		host.outcomes.listing = "fails";
		const { summaries, ended } = await startMonitor();

		await passDeadline();

		expect(summaries()).toEqual([expect.stringContaining("watcher killed at deadline (timed_out)")]);
		expectDoubt(summaries()[0] ?? "", host.shell(), "npm run watch", LISTING_FAILED);
		expect(ended.map((event) => event.reason)).toEqual(["timeout"]);
	});

	it("stays listed until its stop is known, and a disposal meanwhile ends it once without a summary", async () => {
		host.outcomes.taskkill = "held";
		const { monitorRegistry, summaries, ended } = await startMonitor();
		await passDeadline();
		// The shell ends on its own while taskkill has not answered yet.
		host.shell().exitByItself();
		await settle();
		expect(monitorRegistry.snapshot()).toHaveLength(1);
		expect(summaries()).toEqual([]);

		monitorRegistry.dispose();
		host.release();
		await settle();

		expect(summaries()).toEqual([]);
		expect(ended.map((event) => event.reason)).toEqual(["disposed"]);
	});
});

it.each(["spawn bash.exe ENOENT", "the supervisor ended, so the command may have started and was ended with its job"])(
	"a bash command whose start failed or is uncertain on Windows is an error that says why: %s",
	async (reason) => {
		host.startError = reason;

		const result = await createPtyBashTool(toolContext()).execute("bash", { command: "npm run deploy" });

		expect(result.isError).toBe(true);
		expect(result.details).toMatchObject({ status: "start_error" });
		expect(result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n")).toContain(reason);
	},
);
