import { type Ticker, tickerClock } from "@earendil-works/pi-tui";
import { readToolProgress } from "../tool-progress.ts";
import { hasCompletedTodoTasks, TODO_STRIKE_FRAME_INTERVAL_MS, TODO_STRIKE_TOTAL_FRAMES } from "./todo-strike.ts";
import type { ToolExecutionRenderState } from "./tool-execution-types.ts";

const PENDING_RENDER_FRAME_INTERVAL_MS = 80;

/** Edit-like cards spin while their arguments stream in. */
export function streamsEditLikeArgs(toolName: string, argsComplete: boolean): boolean {
	return !argsComplete && ["edit", "write", "apply_patch"].includes(toolName);
}

/** A card spins while edit-like arguments stream in, or while a partial task or progress result is showing. */
export function toolCardSpins(toolName: string, card: ToolExecutionRenderState): boolean {
	const isStreamingArgs = streamsEditLikeArgs(toolName, card.argsComplete);
	const isPartialTask = card.isPartial && toolName === "task" && card.result !== undefined;
	const isPartialProgress =
		card.isPartial && card.result !== undefined && readToolProgress(card.result.details) !== undefined;
	return isStreamingArgs || isPartialTask || isPartialProgress;
}

/** A finished, successful todo card that completed tasks strikes them through once. */
export function toolCardStrikes(toolName: string, card: ToolExecutionRenderState): boolean {
	return (
		toolName === "todo" &&
		card.executionStarted &&
		!card.isPartial &&
		card.result !== undefined &&
		!card.result.isError &&
		hasCompletedTodoTasks(card.result.details)
	);
}

export interface ToolExecutionAnimationHost {
	/** The card's output changed: drop its render cache. */
	invalidate(): void;
	/** Rebuild the card's display and ask the terminal for a frame. */
	redraw(): void;
	/** Whether the card draws the spinner frame: a step it does not draw changes nothing on screen. */
	drawsSpinnerFrame(): boolean;
}

/** A tool card's spinner and todo-strike tickers and the frame they advance. */
export class ToolExecutionAnimation {
	readonly #host: ToolExecutionAnimationHost;
	#spinner: Ticker | undefined;
	#strike: Ticker | undefined;
	#frame: number | undefined;

	constructor(host: ToolExecutionAnimationHost) {
		this.#host = host;
	}

	get frame(): number | undefined {
		return this.#frame;
	}

	get running(): boolean {
		return this.#spinner !== undefined || this.#strike !== undefined;
	}

	spin(on: boolean): void {
		if (on) this.#startSpinner();
		else this.#stopSpinner();
	}

	strike(on: boolean): void {
		if (!on) {
			this.#stopStrike();
			return;
		}
		if (this.#strike) return;
		this.#frame = 0;
		this.#strike = tickerClock.every(TODO_STRIKE_FRAME_INTERVAL_MS, () => {
			const next = (this.#frame ?? 0) + 1;
			if (next > TODO_STRIKE_TOTAL_FRAMES) {
				this.#stopStrike();
				return;
			}
			this.#frame = next;
			this.#host.invalidate();
			this.#host.redraw();
		});
	}

	stop(): void {
		this.#stopSpinner();
		this.#stopStrike();
	}

	#startSpinner(): void {
		if (this.#spinner) return;
		this.#spinner = tickerClock.every(PENDING_RENDER_FRAME_INTERVAL_MS, () => {
			this.#frame = ((this.#frame ?? -1) + 1) % 10;
			if (!this.#host.drawsSpinnerFrame()) return;
			this.#host.invalidate();
			this.#host.redraw();
		});
	}

	#stopSpinner(): void {
		if (!this.#spinner) return;
		this.#spinner.stop();
		this.#spinner = undefined;
		if (!this.#strike) this.#frame = undefined;
		this.#host.invalidate();
	}

	#stopStrike(): void {
		if (this.#strike) {
			this.#strike.stop();
			this.#strike = undefined;
		}
		if (!this.#spinner && this.#frame !== undefined) {
			this.#frame = undefined;
			this.#host.invalidate();
			this.#host.redraw();
		}
	}
}
