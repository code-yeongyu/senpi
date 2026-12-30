/** The frame interval of the working-row shimmer, the fastest ticker, and the grid every slower ticker steps on. */
export const TICKER_GRID_MS = 32;

/**
 * Under Node a timer can fire a fraction of a millisecond before its delay, and float sums of periods drift by far
 * less; a step due within this much of a tick runs in that tick. It stays below one millisecond, so integer times
 * keep their exact order.
 */
const DUE_TOLERANCE_MS = 0.5;

export interface Ticker {
	stop(): void;
}

/**
 * An interval timer that keeps its average rate: each step is due one period after the last was due, not after its timer
 * fired, so lateness never adds up. A step the event loop blocked for a whole period is skipped.
 */
export function steadyInterval(periodMs: number, step: () => void): Ticker {
	let dueAt = performance.now();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const arm = (): void => {
		const now = performance.now();
		dueAt = dueAt + periodMs > now ? dueAt + periodMs : now + periodMs;
		// Runtimes drop the fraction of a delay, so round to the nearest millisecond here.
		timer = setTimeout(run, Math.round(Math.min(periodMs, dueAt - now)));
		timer.unref?.();
	};
	const run = (): void => {
		arm();
		step();
	};
	arm();
	return { stop: () => clearTimeout(timer) };
}

interface TickerEntry {
	readonly periodMs: number;
	readonly step: () => void;
	/** When the next step is due, in milliseconds after the grid origin. */
	dueMs: number;
}

/**
 * One clock for the animation tickers of a process: the working-row shimmer, the hook-status row, tool-card spinners,
 * todo strikes and live eval rows. A ticker steps once per period on its own phase, so it takes exactly the steps its
 * own interval timer would, but each step runs at the first tick of a shared {@link TICKER_GRID_MS} grid at or after
 * its due time: less than one grid tick late, never dropped and never repeated. Every step due by a tick runs in that
 * tick's one timer callback, so the render requests those steps make coalesce into one frame per tick instead of one
 * frame per ticker; a terminal presents once per frame, whatever changed. The clock wakes only for ticks with a step
 * due and holds no timer while no ticker runs. A ticker faster than the grid keeps an interval timer of its own, so
 * each of its steps is still painted.
 */
export class TickerClock {
	readonly #entries = new Set<TickerEntry>();
	/** `performance.now()` of grid point 0: the first due time of the ticker that started the idle clock. */
	#originMs = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;

	/**
	 * Steps `step` every `periodMs`. `phaseMs` says how far into its period the ticker's content already is, so the
	 * steps fall on that content's own boundaries; by default the first step is one period away, as with `setInterval`.
	 */
	every(periodMs: number, step: () => void, phaseMs = 0): Ticker {
		if (periodMs < TICKER_GRID_MS) return steadyInterval(periodMs, step);
		const now = performance.now();
		const firstDue = now + periodMs - (((phaseMs % periodMs) + periodMs) % periodMs);
		if (this.#entries.size === 0) this.#originMs = firstDue;
		const entry: TickerEntry = { periodMs, step, dueMs: firstDue - this.#originMs };
		this.#entries.add(entry);
		this.#schedule(now);
		return {
			stop: () => {
				if (this.#entries.delete(entry)) this.#schedule(performance.now());
			},
		};
	}

	#tick(): void {
		this.#timer = undefined;
		const now = performance.now();
		const nowMs = now - this.#originMs;
		try {
			// A step may stop or start tickers: a stopped one never steps again, a started one waits for its own due time.
			for (const entry of [...this.#entries]) {
				if (entry.dueMs > nowMs + DUE_TOLERANCE_MS || !this.#entries.has(entry)) continue;
				// The next due time keeps the ticker's phase. A step that a blocked event loop left a whole period behind is
				// skipped rather than replayed in a burst, as an interval timer does.
				const behindMs = Math.max(0, nowMs - entry.dueMs);
				entry.dueMs += entry.periodMs * (Math.floor(behindMs / entry.periodMs) + 1);
				entry.step();
			}
		} finally {
			this.#schedule(now);
		}
	}

	/** Re-arms the one timer for the next tick with a step due; tickers start and stop rarely, so it is always fresh. */
	#schedule(now: number): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		if (this.#entries.size === 0) return;
		let dueMs = Number.POSITIVE_INFINITY;
		for (const entry of this.#entries) dueMs = Math.min(dueMs, entry.dueMs);
		const wakeMs = Math.ceil((dueMs - DUE_TOLERANCE_MS) / TICKER_GRID_MS) * TICKER_GRID_MS;
		this.#timer = setTimeout(() => this.#tick(), Math.max(0, Math.ceil(this.#originMs + wakeMs - now)));
		this.#timer.unref?.();
	}
}

export const tickerClock = new TickerClock();
