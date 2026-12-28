// fs.watch misses events under rename-heavy writers, so file monitors poll. A paused watch
// leaves the poll entirely (zero stat/digest work, and zero wakeups once none is left) and resume()
// runs one immediate check, so a change made during the pause is still detected and fired.
export const FILE_MONITOR_POLL_MS = 250;

/** One timer for every file watch of the process: a timer each woke a resting session once per watch. */
const polled = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

function poll(): void {
	for (const check of [...polled]) check();
}

export class FileWatchLoop {
	readonly #check: () => void;
	#stopped = false;

	constructor(check: () => void) {
		// Its own function, so two watches given the same check are still polled once each.
		this.#check = () => check();
		this.#start();
	}

	pause(): void {
		polled.delete(this.#check);
		if (polled.size > 0) return;
		clearInterval(timer);
		timer = undefined;
	}

	resume(): void {
		if (this.#stopped || polled.has(this.#check)) return;
		this.#start();
		this.#check();
	}

	stop(): void {
		this.#stopped = true;
		this.pause();
	}

	#start(): void {
		polled.add(this.#check);
		timer ??= setInterval(poll, FILE_MONITOR_POLL_MS);
	}
}
