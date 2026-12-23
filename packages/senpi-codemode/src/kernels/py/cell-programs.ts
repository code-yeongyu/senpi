import type { KernelProgram, KernelProgramReader } from "../shared/kernel-programs.ts";

/** How long a stopped cell's programs get to honour SIGTERM before SIGKILL. */
const TERM_GRACE_MS = 1_000;
const KILL_WAIT_MS = 500;
const EXIT_POLL_MS = 25;

export type SignalProgram = (pid: number, signal: NodeJS.Signals) => void;

/**
 * The programs one cell started, told apart from what earlier cells left running on purpose. A program is the cell's
 * when it was not there as the cell began and its parents lead to the kernel without passing one that was. A program
 * whose parent is gone is the cell's only when nothing ran as the cell began: an earlier program could have started it
 * and exited since. Anything unproven is spared.
 */
export class CellPrograms {
	readonly #kernelPid: number;
	readonly #reader: KernelProgramReader;
	readonly #signal: SignalProgram;
	readonly #earlier: ReadonlyMap<number, KernelProgram> | undefined;
	readonly #owned = new Map<number, KernelProgram>();
	#stopping: Promise<unknown> = Promise.resolve();

	constructor(
		kernelPid: number,
		reader: KernelProgramReader,
		signal: SignalProgram = (pid, name) => void process.kill(pid, name),
	) {
		this.#kernelPid = kernelPid;
		this.#reader = reader;
		this.#signal = signal;
		const earlier = reader.under(kernelPid);
		this.#earlier = earlier && new Map(earlier.map((program) => [program.pid, program]));
	}

	/**
	 * Finds the cell's programs that are running now and returns them. An interrupt calls this before SIGINT: Python then
	 * kills the shell it waits on, and with it the only link between the kernel and the shell's pipeline.
	 */
	collect(): readonly KernelProgram[] {
		const earlier = this.#earlier;
		const running = earlier && this.#reader.under(this.#kernelPid);
		if (!earlier || !running) return [];
		const byPid = new Map(running.map((program) => [program.pid, program]));
		const isEarlier = (program: KernelProgram) => isSame(earlier.get(program.pid), program);
		const isOwned = (program: KernelProgram): boolean => {
			const seen = new Set<number>();
			for (let at: KernelProgram | undefined = program; at && !seen.has(at.pid); at = byPid.get(at.ppid)) {
				if (isEarlier(at)) return false;
				if (at.ppid === this.#kernelPid || isSame(this.#owned.get(at.pid), at)) return true;
				seen.add(at.pid);
			}
			return earlier.size === 0;
		};
		const found = running.filter((program) => !isSame(this.#owned.get(program.pid), program) && isOwned(program));
		for (const program of found) this.#owned.set(program.pid, program);
		return found;
	}

	/** Sends SIGTERM to `programs` at once; {@link stopped} settles when they are gone or were sent SIGKILL. */
	stop(programs: readonly KernelProgram[]): void {
		this.#send(programs, "SIGTERM");
		this.#stopping = Promise.all([this.#stopping, this.#finish(programs)]);
	}

	async stopped(): Promise<void> {
		await this.#stopping;
	}

	async #finish(programs: readonly KernelProgram[]): Promise<void> {
		const survivors = await this.#waitForExit(programs, TERM_GRACE_MS);
		if (survivors.length === 0) return;
		this.#send(survivors, "SIGKILL");
		await this.#waitForExit(survivors, KILL_WAIT_MS);
	}

	#send(programs: readonly KernelProgram[], signal: NodeJS.Signals): void {
		for (const program of this.#running(programs)) {
			try {
				this.#signal(program.pid, signal);
			} catch {
				// It exited since the check, or it changed user and is not ours to signal.
			}
		}
	}

	#running(programs: readonly KernelProgram[]): readonly KernelProgram[] {
		return programs.filter((program) => isSame(this.#reader.at(program.pid), program));
	}

	async #waitForExit(programs: readonly KernelProgram[], boundMs: number): Promise<readonly KernelProgram[]> {
		const deadline = performance.now() + boundMs;
		let running = this.#running(programs);
		while (running.length > 0 && performance.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, EXIT_POLL_MS));
			running = this.#running(running);
		}
		return running;
	}
}

function isSame(known: KernelProgram | undefined, program: KernelProgram): boolean {
	return known?.pid === program.pid && known.startedAt === program.startedAt;
}
