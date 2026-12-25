import { mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { makeSandbox, track } from "../../.agents/skills/senpi-qa/scripts/lib/common.mjs";
import { startFakeModelServer } from "../../.agents/skills/senpi-qa/scripts/lib/fake-model-server.mjs";
import { writeMockModelsJson } from "../../.agents/skills/senpi-qa/scripts/lib/mock-loop-support.mjs";
import { withTimeout } from "../../.agents/skills/senpi-qa/scripts/lib/with-timeout.mjs";
import { BenchError } from "./errors.ts";
import type { Measurement, PathSession } from "./path.ts";
import { ProcessTree } from "./process-tree.ts";
import { RequestLog } from "./request-log.ts";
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

	static async open({ answer }: HomeOptions = {}): Promise<CommandHome> {
		const target = readTarget();
		await using cleanup = new AsyncDisposableStack();
		const box = cleanup.adopt(makeSandbox("user-path"), (used) => used.cleanup());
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
	 * Runs a command that ends, and measures it from its start until its exit. Its peak memory is left out: Linux
	 * starts that figure of a child at the driver's own peak.
	 */
	async run(command: readonly string[], input = ""): Promise<FinishedCommand> {
		const traceDir = this.#nextTraceDir();
		const prefix = this.#mode === "counts" ? traceCommand(traceDir) : [];
		const epochMs = Date.now();
		const startedAt = performance.now();
		const child = Bun.spawn([...prefix, ...command], {
			cwd: this.cwd,
			env: this.#env,
			stdin: new Blob([input]),
			stdout: "pipe",
			stderr: "pipe",
		});
		track(child);
		const tree = new ProcessTree(child.pid, this.dir);
		this.#cleanup.defer(() => tree.kill());
		const ended = child.exited.then((code) => ({ code, at: performance.now() }));
		const [{ code, at }, output, errors] = await withTimeout(
			Promise.all([ended, new Response(child.stdout).text(), new Response(child.stderr).text()]),
			`the exit of ${command.join(" ")}`,
			EXIT_LIMIT_MS,
		);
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
		const metrics = { wallMs: [at - startedAt], cpuMs: [Number(usage.cpuTime.total) / 1000] };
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
): Promise<void> {
	const run = async (home: CommandHome): Promise<Measurement> => {
		const { output, measured } = await home.run([...home.omo, ...args]);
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
