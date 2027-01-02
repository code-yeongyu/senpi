import { Terminal } from "@xterm/headless";
import { track } from "../../.agents/skills/senpi-qa/scripts/lib/common.mjs";
import {
	createResumeScreen,
	waitForStartupComplete,
} from "../../.agents/skills/senpi-qa/scripts/lib/tui-resume-screen.mjs";
import {
	actionCounts,
	countMetrics,
	countScreenPaints,
	procCountersAvailable,
	snapshotTree,
	type EndedProcess,
	type ProcessCounters,
} from "./counts.ts";
import { BenchError, errorText } from "./errors.ts";
import { exitUsage, type ExitUsage } from "./exit-usage.ts";
import type { Measurement, ModelRequest } from "./path.ts";
import { ProcessTree, type TreeReading } from "./process-tree.ts";
import type { RequestLog } from "./request-log.ts";
import { readTrace, traceCommand } from "./syscall-trace.ts";

const COLS = 120;
const ROWS = 40;
/** Longest wait for any one thing to appear on screen. A turn of a 106 MB session may take that long. */
const WAIT_LIMIT_MS = 120_000;
/**
 * The TUI holds a repaint until 16 ms after the previous one, so an action sent straight after a frame would measure
 * that throttle. Output silent for longer than this means the next action meets an idle screen, as a person's does.
 */
const QUIET_MS = 40;

export type Screen = ReturnType<typeof createResumeScreen>;

export type Mode = "timing" | "counts";

export interface OmoLaunch {
	readonly command: readonly string[];
	readonly cwd: string;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly home: string;
	readonly mode: Mode;
	readonly traceDir: string;
	readonly requests: RequestLog;
	/** performance.now() value after which every wait fails. */
	readonly deadline: number;
}

/** The point an action starts from. */
export interface Mark {
	readonly epochMs: number;
	/** performance.now() value when the mark was taken. */
	readonly at: number;
	readonly tree: Pick<TreeReading, "cpuMs" | "bytesRead" | "bytesWritten">;
	/** Terminal bytes received so far, and how long the output read so far is. */
	readonly terminalBytes: number;
	readonly rawLength: number;
}

interface Chunk {
	readonly text: string;
	readonly at: number;
}

/** One omo process on its own pseudo-terminal, with the screen a user would see. */
export class OmoTerminal implements AsyncDisposable {
	readonly startedAt: number;
	/** Marks the process start, when nothing had been used yet. */
	readonly start: Mark;
	readonly #launch: OmoLaunch;
	readonly #process: Bun.Subprocess;
	readonly #pty: Bun.Terminal;
	readonly #tree: ProcessTree;
	readonly #screen: Screen;
	readonly #decoder = new TextDecoder();
	readonly #stream: { raw: string; exit: { readonly code: number } | null; readonly listeners: Set<() => void> } = {
		raw: "",
		exit: null,
		listeners: new Set(),
	};
	readonly #unread: Chunk[] = [];
	#terminalBytes = 0;
	#countsBefore: ReadonlyMap<number, ProcessCounters> = new Map();
	#parsing = false;
	#shownAt = 0;
	#arrivedAt = 0;

	constructor(launch: OmoLaunch) {
		this.#launch = launch;
		this.#screen = createResumeScreen(this.#stream, { cols: COLS, rows: ROWS, Terminal: this.#screenTerminal() });
		const prefix = launch.mode === "counts" ? traceCommand(launch.traceDir) : [];
		this.#pty = new Bun.Terminal({
			cols: COLS,
			rows: ROWS,
			data: (_pty, data) => {
				this.#arrivedAt = performance.now();
				this.#terminalBytes += data.byteLength;
				this.#unread.push({ text: this.#decoder.decode(data, { stream: true }), at: this.#arrivedAt });
				this.#showNext();
			},
		});
		this.startedAt = performance.now();
		this.start = {
			epochMs: Date.now(),
			at: this.startedAt,
			tree: { cpuMs: 0, bytesRead: 0, bytesWritten: 0 },
			terminalBytes: 0,
			rawLength: 0,
		};
		this.#process = Bun.spawn([...prefix, ...launch.command], {
			cwd: launch.cwd,
			env: launch.env,
			terminal: this.#pty,
		});
		track(this.#process);
		this.#tree = new ProcessTree(this.#process.pid, launch.home);
		void this.#process.exited.then((code) => {
			this.#stream.exit = { code };
			this.#notify();
		});
	}

	/** Sends keystrokes and returns the moment they were written. */
	type(keys: string): number {
		const at = performance.now();
		this.#pty.write(keys);
		return at;
	}

	/** Resolves with the arrival time of the output that made `predicate` true at a frame boundary. */
	async waitFor(label: string, predicate: (screen: Screen) => boolean): Promise<number> {
		const limit = this.#remaining();
		let shownAt = 0;
		const observe = (screen: Screen): boolean => {
			shownAt = this.#shownAt;
			return predicate(screen);
		};
		try {
			await this.#screen.waitFor(observe, label, limit);
		} catch (error) {
			throw this.#failure(label, error);
		}
		return shownAt;
	}

	/** Resolves when the composer holds exactly `text`. */
	composerShows(text: string): Promise<number> {
		return this.waitFor(
			`composer showing ${JSON.stringify(text)}`,
			(screen) => screen.editor()?.slice(1).trim() === text,
		);
	}

	/** Resolves when startup has finished and a submitted prompt would be accepted. */
	async ready(): Promise<void> {
		try {
			await waitForStartupComplete(this.#pty, this.#screen, { timeoutMs: this.#remaining() });
		} catch (error) {
			throw this.#failure("finished startup", error);
		}
	}

	/** Resolves when no output has arrived for QUIET_MS. */
	async quiet(): Promise<void> {
		const giveUpAt = performance.now() + this.#remaining();
		for (;;) {
			const silentMs = performance.now() - this.#arrivedAt;
			if (silentMs >= QUIET_MS) return;
			if (performance.now() > giveUpAt) throw this.#failure("quiet screen", undefined);
			await Bun.sleep(QUIET_MS - silentMs);
		}
	}

	/** Resolves when omo has stopped using CPU, with the moment it did so, which is never before this call. */
	async idle(): Promise<number> {
		const since = await this.#tree.idleSince(performance.now() + this.#remaining());
		if (since === undefined) throw this.#failure("idle process", undefined);
		return since;
	}

	/** Resolves with agent turn number `turn` of the sample, counted from 1, once omo has sent its request. */
	request(turn: number): Promise<ModelRequest> {
		return this.#until(`model request ${turn}`, this.#launch.requests.turn(turn));
	}

	/** Resolves with the moment the last byte of the answer to that request was sent. */
	async answered(turn: number): Promise<number> {
		const { answeredAt } = await this.request(turn);
		return this.#until(`the end of answer ${turn}`, answeredAt);
	}

	/** Starts a measurement that leaves out everything before now. */
	mark(): Mark {
		this.#tree.resetPeaks();
		this.#countsBefore = procCountersAvailable() ? snapshotTree(this.#tree) : new Map();
		return {
			epochMs: Date.now(),
			at: performance.now(),
			tree: this.#tree.read(),
			terminalBytes: this.#terminalBytes,
			rawLength: this.#stream.raw.length,
		};
	}

	/** Ends a measurement: `wallMs` holds the time of each action since `from`, `otherMs` further times by name. */
	measure(from: Mark, wallMs: readonly number[], otherMs: Measurement["metrics"] = {}): Measurement {
		const actions = wallMs.length;
		const now = this.#tree.read();
		const exited = this.#endedUsage();
		const perAction = (total: number): readonly number[] => [total / actions];
		const counts = procCountersAvailable()
			? actionCounts(this.#countsBefore, snapshotTree(this.#tree), this.#endedProcesses())
			: undefined;
		const terminal = {
			bytes: this.#terminalBytes - from.terminalBytes,
			paints: countScreenPaints(this.#stream.raw, from.rawLength),
		};
		const counted = countMetrics(counts, actions, terminal);
		const sideRequests = [
			this.#launch.requests.sideRequestsBetween(from.at, performance.now()) / actions,
		];
		if (this.#launch.mode === "timing") {
			const cpuMs = perAction(exited === undefined ? now.cpuMs - from.tree.cpuMs : exited.cpuMs - from.tree.cpuMs);
			const peakRssMb = exited === undefined ? now.peakRssMb : exited.peakRssMb;
			return {
				actions,
				metrics: { wallMs, ...otherMs, cpuMs, peakRssMb: [peakRssMb], ...counted, modelSideRequests: sideRequests },
			};
		}
		const trace = readTrace(this.#launch.traceDir, from.epochMs);
		return {
			actions,
			metrics: {
				filesOpened: perAction(trace.filesOpened),
				moduleLoads: perAction(trace.moduleLoads),
				processesSpawned: perAction(trace.processesSpawned),
				bytesRead: perAction(now.bytesRead - from.tree.bytesRead),
				bytesWritten: perAction(now.bytesWritten - from.tree.bytesWritten),
				...counted,
			},
		};
	}

	/** The root process's CPU time and peak memory at its exit, from wait4 (resourceUsage). */
	#endedUsage(): ExitUsage | undefined {
		if (this.#stream.exit === null) return undefined;
		const usage = this.#process.resourceUsage();
		return usage === undefined ? undefined : exitUsage(usage);
	}

	/** The root's switches when it ended during the action: /proc is gone, Bun's resource usage is not. */
	#endedProcesses(): readonly EndedProcess[] {
		if (this.#stream.exit === null) return [];
		const usage = this.#process.resourceUsage();
		if (usage === undefined) return [];
		const { voluntary, involuntary } = usage.contextSwitches;
		return [
			{
				pid: this.#process.pid,
				counters: { voluntarySwitches: voluntary, involuntarySwitches: involuntary },
			},
		];
	}

	/** Leaves omo as a person does, with Ctrl+D at the empty composer, and waits until it has ended. */
	async quit(): Promise<void> {
		this.type("\x04");
		await this.#until("exit after Ctrl+D", this.#process.exited);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		try {
			await this.#tree.kill();
		} finally {
			this.#pty.close();
			this.#screen.dispose();
		}
	}

	/** Waits for something other than output, but no longer than omo runs or the time limit allows. */
	async #until<T>(label: string, awaited: Promise<T>): Promise<T> {
		const limit = Promise.withResolvers<never>();
		const giveUp = (): void => limit.reject(this.#failure(label, undefined));
		const timer = setTimeout(giveUp, this.#remaining());
		const onChange = (): void => {
			if (this.#stream.exit !== null) giveUp();
		};
		this.#stream.listeners.add(onChange);
		onChange();
		try {
			return await Promise.race([awaited, limit.promise]);
		} finally {
			clearTimeout(timer);
			this.#stream.listeners.delete(onChange);
		}
	}

	#remaining(): number {
		return Math.max(1, Math.round(Math.min(WAIT_LIMIT_MS, this.#launch.deadline - performance.now())));
	}

	/**
	 * A terminal that hands over one chunk at a time and answers the queries omo sends, as a real one does. The next
	 * chunk goes in only after the screen has judged the previous one, so a match is always dated by its own chunk.
	 */
	#screenTerminal(): typeof Terminal {
		const parsed = (): void => {
			this.#parsing = false;
			this.#showNext();
		};
		const reply = (answer: string): void => {
			this.#pty.write(answer);
		};
		return class extends Terminal {
			constructor(options?: ConstructorParameters<typeof Terminal>[0]) {
				super(options);
				this.onData(reply);
			}
			override write(data: string | Uint8Array, callback?: () => void): void {
				super.write(data, () => {
					callback?.();
					parsed();
				});
			}
		};
	}

	#showNext(): void {
		if (this.#parsing) return;
		const chunk = this.#unread.shift();
		if (chunk === undefined) return;
		if (chunk.text === "") return this.#showNext();
		this.#parsing = true;
		this.#shownAt = chunk.at;
		this.#stream.raw += chunk.text;
		this.#notify();
	}

	#notify(): void {
		for (const listener of this.#stream.listeners) listener();
	}

	#failure(label: string, cause: unknown): BenchError {
		const { exit } = this.#stream;
		const reason = exit === null ? "never came" : `never came: omo exited with code ${exit.code}`;
		const screen = this.#screen.rows().filter((row: string) => row !== "");
		const detail = screen.length === 0 ? "nothing was painted" : `screen:\n${screen.join("\n")}`;
		return new BenchError(`${label} ${reason}; ${detail}`, { cause: errorText(cause) });
	}
}
