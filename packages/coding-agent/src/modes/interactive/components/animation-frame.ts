import { type Ticker, tickerClock } from "@earendil-works/pi-tui";

/** Requests a frame per period for as long as each one is painted; a component nobody paints stops ticking. */
export class AnimationFrame {
	private ticker: Ticker | undefined;
	private painted = false;
	private stopped = false;
	private readonly requestRender: () => void;
	private readonly intervalMs: number;

	constructor(requestRender: () => void, intervalMs = 80) {
		this.requestRender = requestRender;
		this.intervalMs = intervalMs;
	}

	schedule(): void {
		if (this.stopped) return;
		this.painted = true;
		this.ticker ??= tickerClock.every(this.intervalMs, () => {
			if (!this.painted) return this.cancel();
			this.painted = false;
			this.requestRender();
		});
	}

	cancel(): void {
		this.ticker?.stop();
		this.ticker = undefined;
	}

	dispose(): void {
		this.cancel();
		this.stopped = true;
	}
}
