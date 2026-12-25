import { Terminal } from "@xterm/headless";
import { track } from "../../.agents/skills/senpi-qa/scripts/lib/common.mjs";
import {
	createResumeScreen,
	waitForStartupComplete,
} from "../../.agents/skills/senpi-qa/scripts/lib/tui-resume-screen.mjs";
import { BenchError, errorText } from "./errors.ts";
import type { Measurement } from "./path.ts";
import { ProcessTree, type TreeReading } from "./process-tree.ts";
import { readTrace, traceCommand } from "./syscall-trace.ts";

const COLS = 120;
const ROWS = 40;
/** Longest wait for any one thing to appear on screen. */
const WAIT_LIMIT_MS = 20_000;
/**
 * The TUI holds a repaint until 16 ms after the previous one, so an action sent straight after a frame would measure
 * that throttle. Output silent for longer than this means the next action meets an idle screen, as a person's does.
 */
const QUIET_MS = 40;
/** omo keeps working after startup is complete. It counts as idle once it uses at most one CPU tick in this long. */
const IDLE_WINDOW_MS = 250;
const IDLE_CPU_MS = 10;

export type Screen = ReturnType<typeof createResumeScreen>;

export type Mode = "timing" | "counts";

export interface OmoLaunch {
	readonly command: readonly string[];
	readonly cwd: string;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly home: string;
	readonly mode: Mode;
	readonly traceDir: string;
	/** performance.now() value after which every wait fails. */
	readonly deadline: number;
}

/** The point an action starts from. */
export interface Mark {
	readonly epochMs: number;
	readonly tree: Pick<TreeReading, "cpuMs" | "bytesRead" | "bytesWritten">;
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
				this.#unread.push({ text: this.#decoder.decode(data, { stream: true }), at: this.#arrivedAt });
				this.#showNext();
			},
		});
		this.start = { epochMs: Date.now(), tree: { cpuMs: 0, bytesRead: 0, bytesWritten: 0 } };
		this.startedAt = performance.now();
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

	/** Resolves when omo has stopped using CPU, so work left over from startup is not charged to an action. */
	async idle(): Promise<void> {
		const giveUpAt = performance.now() + this.#remaining();
		for (let before = this.#tree.read().cpuMs; ;) {
			await Bun.sleep(IDLE_WINDOW_MS);
			const now = this.#tree.read().cpuMs;
			if (now - before <= IDLE_CPU_MS) return;
			if (performance.now() > giveUpAt) throw this.#failure("idle process", undefined);
			before = now;
		}
	}

	/** Starts a measurement that leaves out everything before now. */
	mark(): Mark {
		this.#tree.resetPeaks();
		return { epochMs: Date.now(), tree: this.#tree.read() };
	}

	/** Ends a measurement: `wallMs` holds the time of each action since `from`. */
	measure(from: Mark, wallMs: readonly number[]): Measurement {
		const actions = wallMs.length;
		const now = this.#tree.read();
		const perAction = (total: number): readonly number[] => [total / actions];
		if (this.#launch.mode === "timing") {
			const cpuMs = perAction(now.cpuMs - from.tree.cpuMs);
			return { actions, metrics: { wallMs, cpuMs, peakRssMb: [now.peakRssMb] } };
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
			},
		};
	}

	/** Leaves omo as a person does, with Ctrl+D at the empty composer, and waits until it has ended. */
	async quit(): Promise<void> {
		this.type("\x04");
		const limit = Promise.withResolvers<never>();
		const timer = setTimeout(() => limit.reject(this.#failure("exit after Ctrl+D", undefined)), this.#remaining());
		try {
			await Promise.race([this.#process.exited, limit.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	async [Symbol.asyncDispose](): Promise<void> {
		try {
			await this.#tree.kill();
		} finally {
			this.#pty.close();
			this.#screen.dispose();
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
