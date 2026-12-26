import { closeSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { makeSandbox, track } from "../../.agents/skills/senpi-qa/scripts/lib/common.mjs";
import { startFakeModelServer } from "../../.agents/skills/senpi-qa/scripts/lib/fake-model-server.mjs";
import { writeMockModelsJson } from "../../.agents/skills/senpi-qa/scripts/lib/mock-loop-support.mjs";
import { actionCounts, countMetrics, procCountersAvailable, readProcessCounters, snapshotTree } from "./counts.ts";
import { BenchError } from "./errors.ts";
import { exitUsage } from "./exit-usage.ts";
import type { Measurement, PathSession } from "./path.ts";
import { ProcessTree } from "./process-tree.ts";
import { RequestLog } from "./request-log.ts";
import { removeRuntimeSnapshots } from "./runtime-snapshots.ts";
import { readTrace, traceCommand } from "./syscall-trace.ts";
import { type Mode, OmoTerminal } from "./terminal.ts";

/** Longest a command may take to end. */
const EXIT_LIMIT_MS = 20_000;
/** Longest a home may be in use; the driver's own limit for a run does not reach these processes. */
const HOME_LIMIT_MS = 60_000;

interface Target {
	readonly omoRoot: string;
	readonly mode: Mode;
}

export interface FinishedCommand {
	readonly output: string;
	readonly measured: Measurement;
}

export interface HomeOptions {
	/** The fake model answers its only turn with this many stream chunks of `text`. */
	readonly answer?: { readonly text: string; readonly chunks: number };
	/** The omo root and mode; the driver's own command line when absent. */
	readonly target?: Target;
}

/**
 * Waits until `pid` is a zombie and returns the moment it was seen. Reading /proc without yielding keeps the event
 * loop from reaping the command, so a command that ends during its action still has its /proc counters readable.
 */
function waitForZombie(pid: number, startedAt: number): { readonly at: number; readonly zombie: boolean } {
	const pause = new Int32Array(new SharedArrayBuffer(4));
	for (;;) {
		let stat: string;
		try {
			stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		} catch (error) {
			if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH")) {
				return { at: performance.now(), zombie: false };
			}
			throw error;
		}
		if (stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] === "Z") return { at: performance.now(), zombie: true };
		if (performance.now() - startedAt > EXIT_LIMIT_MS) throw new BenchError(`the exit of pid ${pid} never came`);
		Atomics.wait(pause, 0, 0, 0.25);
	}
}

/** A sample can only start the omo TUI and does not name the omo root or the mode, so they are read as run.ts does. */
function readTarget(): Target {
	const { values } = parseArgs({
		args: process.argv.slice(2),
		strict: false,
		options: { omo: { type: "string" }, counts: { type: "boolean" } },
	});
	if (typeof values.omo !== "string") throw new BenchError("no --omo on the command line of the driver");
	return { omoRoot: resolve(values.omo), mode: values.counts === true ? "counts" : "timing" };
}

/** A new home with a fake model server, in which a path runs commands other than the omo TUI. */
export class CommandHome implements AsyncDisposable {
	readonly omoRoot: string;
	/** The omo command as a shell runs it. */
	readonly omo: readonly string[];
	readonly dir: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly #mode: Mode;
	readonly #env: Readonly<Record<string, string | undefined>>;
	readonly #requests: RequestLog;
	readonly #cleanup: AsyncDisposableStack;
	readonly #deadline = performance.now() + HOME_LIMIT_MS;
	#started = 0;

	private constructor(
		{ omoRoot, mode }: Target,
		box: ReturnType<typeof makeSandbox>,
		requests: RequestLog,
		cleanup: AsyncDisposableStack,
	) {
		this.omoRoot = omoRoot;
		this.omo = ["/bin/sh", join(omoRoot, "packages/omo-native/bin/omo.js")];
		this.dir = box.dir;
		this.cwd = realpathSync(box.cwd);
		this.agentDir = box.agentDir;
		this.#mode = mode;
		this.#env = { ...box.env, TMPDIR: join(box.dir, "tmp"), TERM: "xterm-256color", OMO_DISABLE_POSTHOG: "1" };
		this.#requests = requests;
		this.#cleanup = cleanup;
	}

	static async open({ answer, target = readTarget() }: HomeOptions = {}): Promise<CommandHome> {
		await using cleanup = new AsyncDisposableStack();
		const box = cleanup.adopt(makeSandbox("user-path"), (used) => {
			used.cleanup();
			removeRuntimeSnapshots(target.omoRoot, used.agentDir);
		});
		mkdirSync(join(box.dir, "tmp"));
		const server = cleanup.adopt(await startFakeModelServer({ turns: [answer ?? { text: "OK" }] }), (used) =>
			used.stop(),
		);
		const requests = cleanup.use(new RequestLog(server));
		writeMockModelsJson(box.agentDir, server, "openai-completions");
		return new CommandHome(target, box, requests, cleanup.move());
	}

	/** Starts a command that stays, on a terminal of its own. */
	start(command: readonly string[]): OmoTerminal {
		return this.#cleanup.use(
			new OmoTerminal({
				command,
				cwd: this.cwd,
				env: this.#env,
				home: this.dir,
				requests: this.#requests,
				mode: this.#mode,
				traceDir: this.#nextTraceDir(),
				deadline: this.#deadline,
			}),
		);
	}

	/**
	 * Runs a command that ends, and measures it from its start until its exit. CPU and peak memory are the kernel's
	 * wait4 figures (resourceUsage: utime + stime and ru_maxrss of the command's own process).
	 */
	async run(command: readonly string[], input = ""): Promise<FinishedCommand> {
		const traceDir = this.#nextTraceDir();
		const prefix = this.#mode === "counts" ? traceCommand(traceDir) : [];
		const outFile = `${traceDir}.stdout`;
		const errFile = `${traceDir}.stderr`;
		const epochMs = Date.now();
		const startedAt = performance.now();
		const spawnToFiles = (): ReturnType<typeof Bun.spawn> => {
			const outFd = openSync(outFile, "w");
			const errFd = openSync(errFile, "w");
			try {
				return Bun.spawn([...prefix, ...command], {
					cwd: this.cwd,
					env: this.#env,
					stdin: new Blob([input]),
					stdout: outFd,
					stderr: errFd,
				});
			} finally {
				closeSync(outFd);
				closeSync(errFd);
			}
		};
		const child = spawnToFiles();
		track(child);
		const tree = new ProcessTree(child.pid, this.dir);
		this.#cleanup.defer(() => tree.kill());
		const exit = waitForZombie(child.pid, startedAt);
		const zombie =
			this.#mode === "timing" && exit.zombie && procCountersAvailable() ? readProcessCounters(child.pid) : undefined;
		const code = await child.exited;
		const output = readFileSync(outFile, "utf8");
		const errors = readFileSync(errFile, "utf8");
		if (code !== 0) throw new BenchError(`${command.join(" ")} exited with code ${code}: ${errors}${output}`);
		if (this.#mode === "counts") {
			const { filesOpened, moduleLoads, processesSpawned } = readTrace(traceDir, epochMs);
			const metrics = {
				filesOpened: [filesOpened],
				moduleLoads: [moduleLoads],
				processesSpawned: [processesSpawned],
			};
			return { output, measured: { actions: 1, metrics } };
		}
		const usage = child.resourceUsage();
		if (usage === undefined) throw new BenchError(`no resource usage for ${command.join(" ")}`);
		const ended = exitUsage(usage);
		const metrics: Record<string, readonly number[]> = {
			wallMs: [exit.at - startedAt],
			cpuMs: [ended.cpuMs],
			peakRssMb: [ended.peakRssMb],
		};
		if (procCountersAvailable()) {
			const switches = usage.contextSwitches;
			const ended =
				zombie === undefined
					? []
					: [
							{
								pid: child.pid,
								counters: {
									...zombie,
									voluntarySwitches: switches.voluntary,
									involuntarySwitches: switches.involuntary,
								},
							},
						];
			Object.assign(metrics, countMetrics(actionCounts(new Map(), snapshotTree(tree), ended), 1));
		}
		return { output, measured: { actions: 1, metrics } };
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.#cleanup.disposeAsync();
	}

	#nextTraceDir(): string {
		return join(this.dir, `trace-${this.#started++}`);
	}
}

/** Samples an omo command that prints and ends: first with an empty page cache in a new home, then again there. */
export async function sampleOmoCommand(
	session: PathSession,
	args: readonly string[],
	check: (output: string) => boolean,
	base: (home: CommandHome) => readonly string[] = (home) => home.omo,
): Promise<void> {
	const run = async (home: CommandHome): Promise<Measurement> => {
		const { output, measured } = await home.run([...base(home), ...args]);
		if (!check(output)) throw new BenchError(`omo ${args.join(" ")} printed ${JSON.stringify(output.slice(0, 500))}`);
		return measured;
	};
	await session.sample({ variant: "cold" }, async (sample) => {
		await using home = await CommandHome.open();
		sample.dropPageCache();
		return await run(home);
	});
	await session.sample({ variant: "warm" }, async () => {
		await using home = await CommandHome.open();
		await run(home);
		return await run(home);
	});
}
