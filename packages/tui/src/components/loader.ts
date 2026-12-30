import { type Ticker, tickerClock } from "../ticker-clock.ts";
import type { TUI } from "../tui.ts";
import { Text } from "./text.ts";

export type LoaderMessageFormatter = (message: string, animationElapsedMs: number) => string;
export type LoaderIndicatorFormatter = (frame: string, animationElapsedMs: number) => string;

export interface LoaderIndicatorOptions {
	/** Animation frames. Use an empty array to hide the indicator. */
	frames?: string[];
	/** Frame interval in milliseconds for animated indicators. */
	intervalMs?: number;
	/** Optional indicator formatter called on each message animation frame. */
	indicatorFormatter?: LoaderIndicatorFormatter;
	/** Optional message formatter called on each message animation frame. */
	messageFormatter?: LoaderMessageFormatter;
	/** Frame interval in milliseconds for message animation. Defaults to intervalMs. */
	messageIntervalMs?: number;
	/** Transform the cached formatted message for display without recomputing its content. */
	presentationFormatter?: LoaderMessageFormatter;
	/** Optional display cadence, independent of the message content and decorative frame cadences. */
	presentationIntervalMs?: number;
}

const DEFAULT_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const DEFAULT_INTERVAL_MS = 80;

/**
 * Loader component that updates with an optional spinning animation.
 */
export class Loader extends Text {
	private frames = [...DEFAULT_FRAMES];
	private intervalMs = DEFAULT_INTERVAL_MS;
	private currentFrame = 0;
	private indicatorTicker: Ticker | undefined = undefined;
	private messageTicker: Ticker | undefined = undefined;
	private presentationTicker: Ticker | undefined = undefined;
	private presentationFormatter: LoaderMessageFormatter | undefined = undefined;
	private presentationIntervalMs = DEFAULT_INTERVAL_MS;
	private formattedMessage = "";
	private indicatorFormatter: LoaderIndicatorFormatter | undefined = undefined;
	private messageFormatter: LoaderMessageFormatter | undefined = undefined;
	private messageIntervalMs = DEFAULT_INTERVAL_MS;
	private messageAnimationStartedAt = 0;
	private ui: TUI | null = null;
	private renderIndicatorVerbatim = false;
	private spinnerColorFn: (str: string) => string;
	private messageColorFn: (str: string) => string;
	private message: string = "Loading...";
	private lastDisplayedText: string | undefined = undefined;

	constructor(
		ui: TUI,
		spinnerColorFn: (str: string) => string,
		messageColorFn: (str: string) => string,
		message: string = "Loading...",
		indicator?: LoaderIndicatorOptions,
	) {
		super("", 1, 0);
		this.ui = ui;
		this.spinnerColorFn = spinnerColorFn;
		this.messageColorFn = messageColorFn;
		this.message = message;
		this.setIndicator(indicator);
	}

	render(width: number): string[] {
		return ["", ...super.render(width)];
	}

	start(): void {
		if (this.messageFormatter) {
			this.messageAnimationStartedAt = Date.now();
		}
		this.updateDisplay();
		this.restartAnimation();
	}

	stop(): void {
		this.indicatorTicker?.stop();
		this.indicatorTicker = undefined;
		this.messageTicker?.stop();
		this.messageTicker = undefined;
		this.presentationTicker?.stop();
		this.presentationTicker = undefined;
	}

	dispose(): void {
		this.stop();
	}

	setMessage(message: string): void {
		this.message = message;
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	setIndicator(indicator?: LoaderIndicatorOptions): void {
		this.renderIndicatorVerbatim = indicator !== undefined;
		this.frames = indicator?.frames !== undefined ? [...indicator.frames] : [...DEFAULT_FRAMES];
		this.intervalMs = indicator?.intervalMs && indicator.intervalMs > 0 ? indicator.intervalMs : DEFAULT_INTERVAL_MS;
		this.indicatorFormatter = indicator?.indicatorFormatter;
		this.messageFormatter = indicator?.messageFormatter;
		this.messageIntervalMs =
			indicator?.messageIntervalMs && indicator.messageIntervalMs > 0
				? indicator.messageIntervalMs
				: this.intervalMs;
		this.presentationFormatter = indicator?.presentationFormatter;
		this.presentationIntervalMs =
			indicator?.presentationIntervalMs && indicator.presentationIntervalMs > 0
				? indicator.presentationIntervalMs
				: this.messageIntervalMs;
		this.currentFrame = 0;
		this.messageAnimationStartedAt = Date.now();
		this.start();
	}

	private restartAnimation(): void {
		this.stop();
		const animatesMessage = this.indicatorFormatter !== undefined || this.messageFormatter !== undefined;
		const presentationHasTicker =
			(animatesMessage && this.presentationIntervalMs === this.messageIntervalMs) ||
			(this.frames.length > 1 && this.presentationIntervalMs === this.intervalMs);
		// The row's own frames (the shimmer) register first: on an idle clock they set the grid.
		if (this.presentationFormatter && !presentationHasTicker) {
			this.presentationTicker = tickerClock.every(this.presentationIntervalMs, () => this.updateDisplay(false));
		}
		if (animatesMessage) {
			this.messageAnimationStartedAt = Date.now();
			this.messageTicker = tickerClock.every(this.messageIntervalMs, () => this.updateDisplay());
		}
		if (this.frames.length > 1) {
			this.indicatorTicker = tickerClock.every(this.intervalMs, () => {
				this.currentFrame = (this.currentFrame + 1) % this.frames.length;
				this.updateDisplay();
			});
		}
	}

	protected getRenderedIndicator(animationElapsedMs: number = this.getAnimationElapsedMs()): string {
		const frame = this.frames[this.currentFrame] ?? "";
		if (frame.length === 0) {
			return "";
		}
		if (this.indicatorFormatter) {
			return this.indicatorFormatter(frame, animationElapsedMs);
		}
		return this.renderIndicatorVerbatim ? frame : this.spinnerColorFn(frame);
	}

	private getAnimationElapsedMs(): number {
		return Math.max(0, Date.now() - this.messageAnimationStartedAt);
	}

	private updateDisplay(refreshMessage = true): void {
		const animationElapsedMs = this.getAnimationElapsedMs();
		const renderedFrame = this.getRenderedIndicator(animationElapsedMs);
		const indicator = renderedFrame.length > 0 ? `${renderedFrame} ` : "";
		if (refreshMessage) {
			this.formattedMessage = this.messageFormatter
				? this.messageFormatter(this.message, animationElapsedMs)
				: this.messageColorFn(this.message);
		}
		const renderedMessage = this.presentationFormatter
			? this.presentationFormatter(this.formattedMessage, animationElapsedMs)
			: this.formattedMessage;
		const displayedText = `${indicator}${renderedMessage}`;
		if (displayedText === this.lastDisplayedText) {
			return;
		}
		this.lastDisplayedText = displayedText;
		this.setText(displayedText);
		if (this.ui) {
			this.ui.requestRender();
		}
	}
}
