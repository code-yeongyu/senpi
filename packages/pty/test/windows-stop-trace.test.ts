import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { Duplex } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeWindowsJobEvent, type WindowsJobEvent } from "../runtime/windows-job-supervisor.mjs";
import { PipeFallbackSession, type PipeFallbackSessionExit } from "../src/pipe-fallback.ts";

// senpi#9474, senpi#9480: specs/tla/windows-stop-report.tla.ts is run as a program next to the real session. Both get the
// same actions, and after each one the state the model claims must be the state the session and the fake Windows are in.
// Only Windows is faked: the supervisor process, its control pipe, the process listing and taskkill. The second part does
// the same for the start of an owned session and specs/tla/windows-job-start.tla.ts.

type Action = readonly [name: string, argument?: string | boolean];
interface Model {
	readonly state: () => Readonly<Record<string, string | boolean | number>>;
	readonly [action: string]: (argument?: string | boolean) => unknown;
}

const SPECS = new URL("../../../specs/tla/", import.meta.url);
let directory = "";
let models = 0;

/** A fresh copy of the model: its state lives in module variables, so each trace loads its own. */
async function loadModel(spec: string): Promise<Model> {
	const source = readFileSync(fileURLToPath(new URL(spec, SPECS)), "utf8");
	const names = [...source.matchAll(/^let (\w+)/gm)].map((match) => match[1]);
	const file = join(directory, `model-${models++}.mjs`);
	writeFileSync(file, stripTypeScriptTypes(`${source}\nexport const state = () => ({ ${names.join(", ")} })\n`));
	return (await import(/* @vite-ignore */ pathToFileURL(file).href)) as Model;
}

/** Above Linux pid_max, so no pid here can name a real process. */
const FIRST_PID = 2 ** 22 + 100;
const PIDS = {
	supervisor: FIRST_PID,
	shell: FIRST_PID + 1,
	child: FIRST_PID + 2,
	grandchild: FIRST_PID + 3,
	stranger: FIRST_PID + 4,
};
type Program = "child" | "grandchild" | "stranger";

class FakeProcess extends EventEmitter {
	readonly pid: number;
	readonly stdin = null;
	readonly stdout = null;
	readonly stderr = null;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	readonly onKill: (signal: NodeJS.Signals) => void;

	constructor(pid: number, onKill: (signal: NodeJS.Signals) => void) {
		super();
		this.pid = pid;
		this.onKill = onKill;
	}

	readonly kill = (signal: NodeJS.Signals): boolean => {
		this.onKill(signal);
		return true;
	};

	unref(): void {}

	end(exitCode: number | null, signal: NodeJS.Signals | null): void {
		if (this.exitCode !== null || this.signalCode !== null) return;
		this.exitCode = exitCode;
		this.signalCode = signal;
		this.emit("exit", exitCode, signal);
		this.emit("close", exitCode, signal);
	}
}

/** The control pipe as senpi holds it: what the supervisor reports comes in, what senpi writes goes out. */
class FakePipe extends Duplex {
	override _read(): void {}
	override _write(_chunk: unknown, _encoding: BufferEncoding, done: () => void): void {
		done();
	}

	report(event: WindowsJobEvent): void {
		this.push(encodeWindowsJobEvent(event));
	}
}

type Query = (error: Error | null, stdout: string, stderr: string) => void;

/** What Windows holds: which programs run, and the questions the session is still waiting on. */
class FakeWindows {
	readonly running = new Set<string>();
	readonly parent: Record<string, number> = {
		child: PIDS.shell,
		grandchild: PIDS.child,
		stranger: FIRST_PID + 90,
	};
	readonly sessionId: Record<string, number> = { child: 1, grandchild: 1, stranger: 1 };
	/** The spawned process: the supervisor of an owned session, else the shell itself. */
	root: FakeProcess | undefined;
	supervisorKilled = false;
	identity: Query | undefined;
	listing: Query | undefined;
	taskkill: { readonly process: EventEmitter; readonly pids: readonly number[] } | undefined;
	readonly control = new FakePipe();
	readonly owned: boolean;

	constructor(owned: boolean) {
		this.owned = owned;
	}

	readonly spawn = (file: string, args: readonly string[]): EventEmitter => {
		if (file.endsWith("taskkill.exe")) {
			const taskkill = new EventEmitter();
			this.taskkill = { process: taskkill, pids: args.map(Number).filter(Number.isInteger) };
			return taskkill;
		}
		this.root = new FakeProcess(this.owned ? PIDS.supervisor : PIDS.shell, (signal) => {
			if (this.owned) this.supervisorKilled = true;
			else this.endShell(null, signal);
		});
		if (!this.owned) this.running.add("shell");
		return this.root;
	};

	readonly execFile = (_file: string, args: readonly string[], _options: unknown, done: Query): void => {
		if (/ProcessId=\d+/.test(args.at(-1) ?? "")) this.identity = done;
		else this.listing = done;
	};

	endShell(exitCode: number | null, signal: NodeJS.Signals | null): void {
		this.running.delete("shell");
		if (!this.owned) this.root?.end(exitCode, signal);
	}

	tell(event: WindowsJobEvent): void {
		this.control.report(event);
	}

	/** pid, parent pid, creation time, Windows session and name, as the listing script prints them. */
	rows(): string {
		const programs: readonly (readonly [Program, number])[] = [
			["child", 210],
			["grandchild", 220],
			["stranger", this.strangerCreatedAt],
		];
		const own = [`${process.pid} 1 100 1 senpi.exe`];
		if (this.running.has("shell")) own.push(`${PIDS.shell} ${process.pid} 200 1 bash.exe`);
		return programs
			.filter(([name]) => this.running.has(name))
			.map(
				([name, createdAt]) =>
					`${PIDS[name]} ${this.parent[name]} ${createdAt} ${this.sessionId[name]} ${name}.exe`,
			)
			.concat(own)
			.join("\r\n");
	}
	strangerCreatedAt = 230;
}

const GRACE_MS = 8_500;
const FORCED_GRACE_MS = 1_000;
const TIMEOUT_MS = 2_000;
const DRAIN_MS = 250;
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Lets promise chains and stream reads of the session finish; no clock runs. */
async function arrive(): Promise<void> {
	for (let turn = 0; turn < 5; turn++) await settle();
}

/** Plays one action in the fake Windows, or asks the real session for it. */
class Replay {
	readonly windows: FakeWindows;
	readonly session: PipeFallbackSession;
	exited = false;
	answer = "none";

	constructor(owned: boolean) {
		this.windows = new FakeWindows(owned);
		vi.spyOn(childProcess, "spawn").mockImplementation(this.windows.spawn as unknown as typeof childProcess.spawn);
		vi.spyOn(childProcess, "execFile").mockImplementation(
			this.windows.execFile as unknown as typeof childProcess.execFile,
		);
		syncBuiltinESMExports();
		this.session = new PipeFallbackSession({
			command: "bash.exe",
			timeoutMs: TIMEOUT_MS,
			windowsJobSupervisor: owned ? { kind: "bun", path: "bun.exe" } : null,
			openWindowsJobControl: (path) => ({ path, connected: Promise.resolve(this.windows.control) }),
		});
		this.session.start();
		void this.session.waitExit().then(() => {
			this.exited = true;
		});
	}

	/** The registry's stop: ask for the end, wait for the exit and the programs together, then by force. */
	async stop(): Promise<void> {
		this.session.kill("SIGTERM");
		const programs = await this.within(this.session.stopLookupMs ?? GRACE_MS);
		if (programs !== undefined) return this.conclude(programs);
		this.session.kill("SIGKILL");
		this.conclude((await this.within(FORCED_GRACE_MS)) ?? { doubt: "the shell did not end" });
	}

	async within(graceMs: number): Promise<{ readonly doubt: string | undefined } | undefined> {
		const timer = Promise.withResolvers<false>();
		const handle = setTimeout(() => timer.resolve(false), graceMs);
		const ended = this.exited
			? this.session.waitLeftoverGone(graceMs)
			: Promise.race([this.session.waitExit().then(() => true), timer.promise]);
		const [gone, doubt] = await Promise.all([ended, this.session.programsUnaccounted(graceMs)]);
		clearTimeout(handle);
		return gone ? { doubt } : undefined;
	}

	conclude({ doubt }: { readonly doubt: string | undefined }): void {
		this.answer = doubt === undefined ? "ended" : "mayStillRun";
	}

	async play([name, argument]: Action): Promise<void> {
		const { windows } = this;
		switch (name) {
			case "openSession":
				break;
			case "supervisorStartsShell":
				windows.running.add("shell");
				windows.tell({ event: "started", pid: PIDS.shell });
				break;
			case "shellStartsChild":
				windows.running.add("child");
				break;
			case "childStartsGrandchild":
				windows.running.add("grandchild");
				break;
			case "childExitsByItself":
				windows.running.delete("child");
				break;
			case "strangerAppears":
				windows.running.add("stranger");
				if (argument === "older") windows.strangerCreatedAt = 150;
				if (argument === "otherSession") windows.sessionId.stranger = 2;
				break;
			case "shellExitsByItself":
				windows.endShell(0, null);
				if (windows.owned) windows.tell({ event: "exit", code: 0 });
				await arrive();
				await vi.advanceTimersByTimeAsync(DRAIN_MS);
				break;
			case "requestStop":
				void this.stop();
				break;
			case "timeoutEnds":
				await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
				void this.within(GRACE_MS).then((programs) => {
					if (programs !== undefined) this.conclude(programs);
				});
				break;
			case "supervisorEnds":
				windows.running.clear();
				windows.root?.end(null, "SIGTERM");
				windows.control.push(null);
				break;
			case "identityAnswers":
				if (argument === "recorded") windows.identity?.(null, "200", "");
				else windows.identity?.(new Error("query failed"), "", "");
				break;
			case "listingAnswers": {
				const answer = windows.listing;
				windows.listing = undefined;
				if (argument === "ok") answer?.(null, windows.rows(), "");
				else answer?.(new Error("query failed"), "", "");
				break;
			}
			case "taskkillAnswers": {
				const taskkill = windows.taskkill;
				windows.taskkill = undefined;
				if (argument === "ok")
					for (const program of ["child", "grandchild", "stranger"] as const)
						if (taskkill?.pids.includes(PIDS[program])) windows.running.delete(program);
				if (argument === "notStarted") {
					taskkill?.process.emit("error", new Error("spawn taskkill.exe ENOENT"));
					break;
				}
				taskkill?.process.emit("spawn");
				taskkill?.process.emit("exit", argument === "ok" ? 0 : 1, null);
				taskkill?.process.emit("close", argument === "ok" ? 0 : 1, null);
				break;
			}
			// The model's report is its own step; the session reports as soon as it knows.
			case "reportOwned":
			case "reportLookup":
				break;
			case "graceEnds":
				await vi.advanceTimersByTimeAsync(GRACE_MS);
				break;
			default:
				throw new Error(`no way to play ${name}`);
		}
		await arrive();
	}

	/** The part of the model's state that can be seen from outside. */
	observe() {
		const { running, listing, taskkill, supervisorKilled, owned } = this.windows;
		return {
			shell: running.has("shell"),
			child: running.has("child"),
			grandchild: running.has("grandchild"),
			stranger: running.has("stranger"),
			waitingFor: listing ? "listing" : taskkill ? "taskkill" : "nothing",
			...(owned ? { supervisorEnding: supervisorKilled } : {}),
		};
	}
}

function claimed(state: ReturnType<Model["state"]>) {
	const runs = (name: string) => state[name] === "running";
	return {
		shell: runs("shell"),
		child: runs("child"),
		grandchild: runs("grandchild"),
		stranger: runs("stranger"),
		waitingFor: state.lookup === "listing" || state.lookup === "taskkill" ? state.lookup : "nothing",
		...(state.owner === "job" ? { supervisorEnding: state.stop !== "none" } : {}),
	};
}

const OWNED: Action = ["openSession", "job"];
const UNOWNED: Action = ["openSession", "none"];
const RECORDED: Action = ["identityAnswers", "recorded"];
const LISTED: Action = ["listingAnswers", "ok"];
const ENDED: Action = ["taskkillAnswers", "ok"];

const TRACES: readonly (readonly [name: string, answer: string, actions: readonly Action[]])[] = [
	[
		"owned: a stop ends a grandchild whose parent had exited",
		"ended",
		[
			OWNED,
			["supervisorStartsShell"],
			["shellStartsChild"],
			["childStartsGrandchild"],
			["childExitsByItself"],
			["requestStop"],
			["supervisorEnds"],
			["reportOwned"],
		],
	],
	["owned: a stop before the shell started", "ended", [OWNED, ["requestStop"], ["supervisorEnds"], ["reportOwned"]]],
	[
		"owned: a stop ends what the shell left behind",
		"ended",
		[
			OWNED,
			["supervisorStartsShell"],
			["shellStartsChild"],
			["shellExitsByItself"],
			["requestStop"],
			["supervisorEnds"],
			["reportOwned"],
		],
	],
	[
		"owned: a timeout ends the programs",
		"ended",
		[OWNED, ["supervisorStartsShell"], ["shellStartsChild"], ["timeoutEnds"], ["supervisorEnds"], ["reportOwned"]],
	],
	[
		"unowned: a program started after the listing is found by the next one",
		"ended",
		[
			UNOWNED,
			["shellStartsChild"],
			RECORDED,
			["requestStop"],
			LISTED,
			["childStartsGrandchild"],
			ENDED,
			LISTED,
			ENDED,
			LISTED,
			["reportLookup"],
		],
	],
	[
		"unowned: a program whose parent had exited is doubt",
		"mayStillRun",
		[
			UNOWNED,
			["shellStartsChild"],
			["childStartsGrandchild"],
			["childExitsByItself"],
			RECORDED,
			["requestStop"],
			LISTED,
			["reportLookup"],
		],
	],
	[
		"unowned: an unrelated candidate is an accepted false warning",
		"mayStillRun",
		[UNOWNED, ["strangerAppears", "candidate"], RECORDED, ["requestStop"], LISTED, ["reportLookup"]],
	],
	...(["older", "otherSession"] as const).map(
		(kind) =>
			[
				`unowned: an unrelated program that cannot be the shell's (${kind}) is no warning`,
				"ended",
				[UNOWNED, ["strangerAppears", kind], RECORDED, ["requestStop"], LISTED, ["reportLookup"]] as const,
			] as const,
	),
	[
		"unowned: a stop waits for the start time before it ends the shell",
		"ended",
		[UNOWNED, ["shellStartsChild"], ["requestStop"], RECORDED, LISTED, ENDED, LISTED, ["reportLookup"]],
	],
	[
		"unowned: a failed taskkill is doubt",
		"mayStillRun",
		[
			UNOWNED,
			["shellStartsChild"],
			RECORDED,
			["requestStop"],
			LISTED,
			["taskkillAnswers", "failed"],
			LISTED,
			["reportLookup"],
		],
	],
	[
		"unowned: a taskkill that failed because the program had just ended is no doubt",
		"ended",
		[
			UNOWNED,
			["shellStartsChild"],
			RECORDED,
			["requestStop"],
			LISTED,
			["childExitsByItself"],
			["taskkillAnswers", "failed"],
			LISTED,
			["reportLookup"],
		],
	],
	[
		"unowned: a taskkill that cannot be started is doubt",
		"mayStillRun",
		[
			UNOWNED,
			["shellStartsChild"],
			RECORDED,
			["requestStop"],
			LISTED,
			["taskkillAnswers", "notStarted"],
			["reportLookup"],
		],
	],
];

/** Plays the start of an owned session. The reports of the supervisor wait here until senpi reads them. */
class StartReplay {
	readonly control = new FakePipe();
	readonly connected = Promise.withResolvers<FakePipe>();
	readonly unread: WindowsJobEvent[] = [];
	readonly session: PipeFallbackSession;
	readonly supervisor = new FakeProcess(PIDS.supervisor, () => {});
	exit: PipeFallbackSessionExit | undefined;
	launched = 0;
	startedDirectly = 0;
	stopped = false;

	constructor(supervisorPath: string) {
		vi.spyOn(childProcess, "spawn").mockImplementation(((file: string) => {
			if (file === supervisorPath) return this.supervisor;
			this.startedDirectly++;
			return new FakeProcess(PIDS.shell, () => {});
		}) as unknown as typeof childProcess.spawn);
		vi.spyOn(childProcess, "execFile").mockImplementation((() => {}) as unknown as typeof childProcess.execFile);
		syncBuiltinESMExports();
		this.session = new PipeFallbackSession({
			command: "bash.exe",
			windowsJobSupervisor: { kind: "bun", path: supervisorPath },
			openWindowsJobControl: (path) => ({ path, connected: this.connected.promise }),
		});
		this.session.onExit((exit) => {
			this.exit = exit;
		});
		this.session.start();
	}

	async play([name, argument]: Action): Promise<void> {
		switch (name) {
			case "supervisorCannotStart":
				this.supervisor.emit("error", new Error("spawn EACCES"));
				break;
			case "senpiSendsCommand":
				this.connected.resolve(this.control);
				break;
			case "preparationEnds":
				if (argument === false) this.unread.push({ event: "error", stage: "supervisor", message: "no job" });
				break;
			case "supervisorLaunchesShell":
				if (argument === false) this.unread.push({ event: "error", stage: "shell", message: "no bash.exe" });
				else this.launched++;
				break;
			case "supervisorAnnouncesShell":
				if (argument === false) this.unread.push({ event: "error", stage: "launched", message: "not in its job" });
				else this.unread.push({ event: "started", pid: PIDS.shell });
				break;
			case "supervisorCannotCount":
				this.unread.push({ event: "error", stage: "launched", message: "no process list" });
				break;
			case "supervisorLosesShell":
				this.unread.push({ event: "error", stage: "launched", message: "no shell handle" });
				break;
			case "shellExits":
				this.unread.push({ event: "exit", code: 0 });
				break;
			case "senpiReadsReport": {
				const report = this.unread.shift();
				if (report === undefined) throw new Error("nothing to read");
				this.control.report(report);
				await arrive();
				if (report.event === "exit") await vi.advanceTimersByTimeAsync(DRAIN_MS);
				break;
			}
			case "senpiNoticesProcessGone":
				this.supervisor.end(1, null);
				break;
			case "senpiReadsEndOfPipe":
				this.control.push(null);
				break;
			case "readingTimeRunsOut":
				await vi.advanceTimersByTimeAsync(DRAIN_MS);
				break;
			// Nothing of these reaches senpi: the supervisor's own steps.
			case "supervisorConnects":
			case "supervisorReadsCommand":
			case "supervisorIsKilled":
			case "jobIsEmpty":
				break;
			case "senpiStops":
				this.stopped = true;
				this.session.kill();
				break;
			default:
				throw new Error(`no way to play ${name}`);
		}
		await arrive();
	}

	get outcome(): string {
		if (this.startedDirectly > 0) return "direct";
		const { exit } = this;
		if (exit === undefined) return "none";
		if (exit.error !== undefined)
			return /may have started/.test(exit.error.message) ? "mayHaveStarted" : "couldNotStart";
		if (exit.exitCode === 0) return "exited";
		return this.stopped ? "stopped" : "ended";
	}
}

const CONNECTED: readonly Action[] = [["supervisorConnects"], ["senpiSendsCommand"], ["supervisorReadsCommand"]];
const LAUNCHED: readonly Action[] = [
	...CONNECTED,
	["preparationEnds", true],
	["supervisorLaunchesShell", true],
	["supervisorAnnouncesShell", true],
];
const READ: Action = ["senpiReadsReport"];
const GONE: Action = ["senpiNoticesProcessGone"];
const PIPE_END: Action = ["senpiReadsEndOfPipe"];

const STARTS: readonly (readonly [name: string, outcome: string, actions: readonly Action[]])[] = [
	["the supervisor cannot be started", "direct", [["supervisorCannotStart"]]],
	["the supervisor dies before it got the command", "direct", [["supervisorConnects"], ["supervisorIsKilled"], GONE]],
	[
		"the supervisor fails before it creates the shell",
		"direct",
		[...CONNECTED, ["preparationEnds", false], READ, GONE, PIPE_END],
	],
	[
		"the shell cannot be created",
		"couldNotStart",
		[...CONNECTED, ["preparationEnds", true], ["supervisorLaunchesShell", false], READ, GONE, PIPE_END],
	],
	[
		"senpi notices the end of the process before it reads that the shell started",
		"ended",
		[...LAUNCHED, ["supervisorIsKilled"], GONE, READ, PIPE_END],
	],
	[
		"the report that the shell started is lost",
		"mayHaveStarted",
		[...LAUNCHED, ["supervisorIsKilled"], GONE, ["readingTimeRunsOut"]],
	],
	[
		"the supervisor dies right after it created the shell",
		"mayHaveStarted",
		[...LAUNCHED.slice(0, -1), ["supervisorIsKilled"], GONE, PIPE_END],
	],
	["the command ends by itself", "exited", [...LAUNCHED, ["shellExits"], READ, READ]],
	[
		"senpi stops the session before it read a report",
		"stopped",
		[...LAUNCHED, ["senpiStops"], GONE, ["readingTimeRunsOut"]],
	],
	[
		"the supervisor fails right after it created the shell",
		"mayHaveStarted",
		[...LAUNCHED.slice(0, -1), ["supervisorAnnouncesShell", false], READ, GONE, PIPE_END],
	],
	[
		"the supervisor loses the shell it reported",
		"mayHaveStarted",
		[...LAUNCHED, ["supervisorLosesShell"], READ, READ, GONE, PIPE_END],
	],
	[
		"the command ended and its programs cannot be counted",
		"exited",
		[...LAUNCHED, ["shellExits"], ["supervisorCannotCount"], READ, READ],
	],
];

describe("the pipe fallback on Windows follows its models", () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform");

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "senpi-stop-trace-"));
		mkdirSync(join(directory, "System32"));
		// cscript.exe is only started by its full path.
		writeFileSync(join(directory, "System32", "cscript.exe"), "");
		vi.stubEnv("SystemRoot", directory);
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		syncBuiltinESMExports();
		if (platform) Object.defineProperty(process, "platform", platform);
		rmSync(directory, { recursive: true, force: true });
	});

	it.each(STARTS)("start: %s", async (name, outcome, actions) => {
		const model = await loadModel("windows-job-start.tla.ts");
		// A supervisor that failed once is not tried again in this process, so every trace has its own.
		const replay = new StartReplay(`bun ${name}.exe`);
		for (const [index, action] of actions.entries()) {
			const before = JSON.stringify(model.state());
			model[action[0]]?.(action[1]);
			const step = `${index + 1}. ${action.join(" ")}`;
			const state = model.state();
			expect(JSON.stringify(state), `${step} does nothing in the model`).not.toBe(before);
			await replay.play(action);
			expect({ runs: replay.launched + replay.startedDirectly, outcome: replay.outcome }, step).toEqual({
				runs: state.runs,
				outcome: state.outcome,
			});
		}
		expect(model.state().outcome).toBe(outcome);
	});

	it.each(TRACES)("stop: %s", async (_name, answer, actions) => {
		const model = await loadModel("windows-stop-report.tla.ts");
		const replay = new Replay(actions[0]?.[1] === "job");
		for (const [index, action] of actions.entries()) {
			const before = JSON.stringify(model.state());
			model[action[0]]?.(action[1]);
			const step = `${index + 1}. ${action.join(" ")}`;
			expect(JSON.stringify(model.state()), `${step} does nothing in the model`).not.toBe(before);
			await replay.play(action);
			expect(replay.observe(), step).toEqual(claimed(model.state()));
		}
		expect(model.state().answer).toBe(answer);
		expect(replay.answer).toBe(answer);
	});
});
