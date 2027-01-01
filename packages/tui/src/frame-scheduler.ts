/** The longest time frames are held in one go. */
export const HOLD_LIMIT_MS = 3000;

export interface FrameTarget {
	paint(): void;
	isBackpressured(): boolean;
	/** Returns a cancel function, or undefined when the terminal cannot report a drain. */
	onDrain(listener: () => void): (() => void) | undefined;
}

/**
 * Decides when requested frames are painted.
 *
 * Frames sit on a grid of one slot per interval. While frames follow each other the grid keeps its phase: the next slot
 * is counted from the last slot, not from when its timer fired, so timer lateness never adds up and the average rate is
 * the asked one. A request after an idle interval paints at once and starts a new grid there. Requests made before a
 * slot share its frame, and nothing runs while no frame is requested.
 */
export class FrameScheduler {
	readonly #target: FrameTarget;
	#intervalMs: number;
	/** `performance.now()` from which the next frame may be painted. */
	#nextSlotAt = 0;
	#requested = false;
	#immediate = false;
	#stopped = false;
	readonly #holds = new Set<symbol>();
	#holdLimit: ReturnType<typeof setTimeout> | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#cancelDrain: (() => void) | undefined;

	constructor(target: FrameTarget, intervalMs: number) {
		this.#target = target;
		this.#intervalMs = intervalMs;
	}

	get intervalMs(): number {
		return this.#intervalMs;
	}

	set intervalMs(intervalMs: number) {
		this.#intervalMs = intervalMs;
	}

	/** Requests left from before the start are dropped: their frames belonged to the last run. */
	start(): void {
		this.#clear();
		this.#stopped = false;
	}

	/** Drop every pending frame. Returns whether one was waiting for the terminal to drain. */
	stop(): boolean {
		const awaitedDrain = this.#cancelDrain !== undefined && this.#requested;
		this.#cancelDrain?.();
		this.#cancelDrain = undefined;
		this.#stopped = true;
		this.#clear();
		return awaitedDrain;
	}

	request(): void {
		if (this.#requested) return;
		this.#requested = true;
		process.nextTick(() => this.#schedule());
	}

	/** Paint on the next tick, ahead of the grid. Requests within one tick share the frame. */
	requestImmediate(): void {
		if (this.#immediate) return;
		this.#immediate = true;
		this.#requested = true;
		process.nextTick(() => {
			if (!this.#immediate) return;
			this.#immediate = false;
			this.#paintRequested();
		});
	}

	/**
	 * Requested frames wait until every hold is released or given up, then share one frame. Returns the release.
	 *
	 * The limit counts from the first hold and no release restarts it: many producers, or one that is stuck while others
	 * finish, must not keep the screen and the user's typing waiting.
	 */
	hold(): () => void {
		const hold = Symbol();
		this.#holds.add(hold);
		if (this.#holdLimit === undefined) {
			this.#holdLimit = setTimeout(() => {
				this.#endHolds();
				// At once: a hold taken before the next slot would keep this frame back for another limit.
				this.#paintRequested();
			}, HOLD_LIMIT_MS);
			this.#holdLimit.unref();
		}
		return () => {
			if (!this.#holds.delete(hold) || this.#holds.size > 0) return;
			this.#endHolds();
			this.#schedule();
		};
	}

	#endHolds(): void {
		clearTimeout(this.#holdLimit);
		this.#holdLimit = undefined;
		this.#holds.clear();
	}

	paintNow(): void {
		this.#clear();
		const now = performance.now();
		const late = now - this.#nextSlotAt;
		// A rounded timer may fire up to half a millisecond early; that frame still belongs to its slot.
		const onGrid = late > -1 && late < this.#intervalMs;
		// After a late frame the next one keeps half an interval's distance, so that fewer refreshes get both.
		this.#nextSlotAt = onGrid
			? Math.max(this.#nextSlotAt + this.#intervalMs, now + this.#intervalMs / 2)
			: now + this.#intervalMs;
		this.#target.paint();
	}

	#clear(): void {
		this.#requested = false;
		this.#immediate = false;
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}

	#schedule(): void {
		if (this.#stopped || this.#timer !== undefined || !this.#requested || this.#holds.size > 0 || this.#awaitDrain())
			return;
		// Runtimes keep whole milliseconds and drop the fraction, so round to the nearest one here.
		const delay = Math.max(0, Math.round(this.#nextSlotAt - performance.now()));
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#paintRequested();
		}, delay);
	}

	#paintRequested(): void {
		if (this.#stopped || !this.#requested || this.#holds.size > 0 || this.#awaitDrain()) return;
		this.paintNow();
	}

	#awaitDrain(): boolean {
		if (!this.#target.isBackpressured()) return false;
		this.#cancelDrain ??= this.#target.onDrain(() => {
			this.#cancelDrain = undefined;
			this.#paintRequested();
		});
		return true;
	}
}
