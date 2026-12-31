const WORKING_STATUS_MESSAGE_SHIMMER_PADDING = 10;
const WORKING_STATUS_MESSAGE_SHIMMER_BAND_HALF_WIDTH = 5;
const WORKING_STATUS_MESSAGE_SHIMMER_SWEEP_MS = 2_000;
const ACTIVE_TOOL_WORKING_LABEL_MAX_LENGTH = 80;
const LARGE_SESSION_ENTRY_THRESHOLD = 1000;

export function largeSessionWorkingStatusInterval(
	sessionEntryCount: number,
	defaultIntervalMs: number,
	largeSessionIntervalMs: number,
): number {
	return sessionEntryCount >= LARGE_SESSION_ENTRY_THRESHOLD ? largeSessionIntervalMs : defaultIntervalMs;
}

export type WorkingStatusRgbColor = {
	r: number;
	g: number;
	b: number;
};

type WorkingStatusTextFrameStyle = {
	base: (text: string) => string;
	glow: (text: string) => string;
	highlight: (text: string) => string;
	shimmer?: (text: string, intensity: number) => string;
};

export type WorkingStatusMessageFrameStyle = WorkingStatusTextFrameStyle & {
	suffix: (text: string) => string;
};

export function formatWorkingElapsedSeconds(elapsedSeconds: number): string {
	const totalSeconds = Math.max(0, Math.floor(elapsedSeconds));
	const seconds = totalSeconds % 60;
	const totalMinutes = Math.floor(totalSeconds / 60);
	if (totalSeconds < 60) {
		return `${totalSeconds}s`;
	}
	if (totalSeconds < 3600) {
		return `${totalMinutes}m ${seconds.toString().padStart(2, "0")}s`;
	}
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	return `${hours}h ${minutes.toString().padStart(2, "0")}m ${seconds.toString().padStart(2, "0")}s`;
}

export function formatWorkingStatusMessage(message: string, elapsedSeconds: number, interruptKey: string): string {
	return `${message} (${formatWorkingElapsedSeconds(elapsedSeconds)} • ${interruptKey} to interrupt)`;
}

export type ToolHookStatusHookName = "PreToolUse" | "PostToolUse";

export function formatToolHookStatusMessage(
	hookName: ToolHookStatusHookName,
	statusMessage: string,
	elapsedSeconds: number,
): string {
	const suffix = statusMessage ? `: ${statusMessage}` : "";
	return `Running ${hookName} hook${suffix} (${formatWorkingElapsedSeconds(elapsedSeconds)})`;
}

export function sanitizeWorkingStatusPlainText(value: string): string {
	return value
		.replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
		.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/[\u0000-\u001f\u007f]+/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function truncateActiveToolWorkingLabel(value: string): string {
	const chars = Array.from(value);
	if (chars.length <= ACTIVE_TOOL_WORKING_LABEL_MAX_LENGTH) {
		return value;
	}
	return `${chars.slice(0, ACTIVE_TOOL_WORKING_LABEL_MAX_LENGTH - 3).join("")}...`;
}

function getActiveToolWorkingDetail(input: unknown): string {
	if (typeof input !== "object" || input === null || !("command" in input)) {
		return "";
	}
	const command = input.command;
	if (typeof command !== "string") {
		return "";
	}
	return sanitizeWorkingStatusPlainText(command);
}

export function formatActiveToolWorkingLabel(toolName: string, input: unknown): string {
	const sanitizedToolName = sanitizeWorkingStatusPlainText(toolName);
	const labelToolName = sanitizedToolName || "tool";
	const detail = getActiveToolWorkingDetail(input);
	const label = detail ? `Running ${labelToolName}: ${detail}` : `Running ${labelToolName}`;
	return truncateActiveToolWorkingLabel(label);
}

function clampColorChannel(value: number): number {
	return Math.max(0, Math.min(255, Math.round(value)));
}

export function blendWorkingStatusShimmerRgbColor(
	highlight: WorkingStatusRgbColor,
	base: WorkingStatusRgbColor,
	amount: number,
): WorkingStatusRgbColor {
	const clampedAmount = Math.max(0, Math.min(1, amount));
	return {
		r: clampColorChannel(highlight.r * clampedAmount + base.r * (1 - clampedAmount)),
		g: clampColorChannel(highlight.g * clampedAmount + base.g * (1 - clampedAmount)),
		b: clampColorChannel(highlight.b * clampedAmount + base.b * (1 - clampedAmount)),
	};
}

/** The theme reads of the working-status shimmer; the interactive `theme` provides them. */
export interface WorkingStatusShimmerTheme {
	readonly name?: string;
	getColorMode(): string;
	getFgAnsi(color: "dim" | "text"): string;
	fg(color: "dim" | "text", text: string): string;
	bold(text: string): string;
}

const RGB_FOREGROUND_PATTERN = /\x1b\[38;2;(\d+);(\d+);(\d+)m/;

const DARK_DEFAULT_WORKING_TEXT_RGB: WorkingStatusRgbColor = {
	r: 229,
	g: 229,
	b: 231,
};
const LIGHT_DEFAULT_WORKING_TEXT_RGB: WorkingStatusRgbColor = {
	r: 17,
	g: 17,
	b: 17,
};
const DARK_DEFAULT_WORKING_BASE_RGB: WorkingStatusRgbColor = {
	r: 102,
	g: 102,
	b: 102,
};
const LIGHT_DEFAULT_WORKING_BASE_RGB: WorkingStatusRgbColor = {
	r: 118,
	g: 118,
	b: 118,
};

function parseAnsiRgbForeground(ansi: string): WorkingStatusRgbColor | undefined {
	const match = RGB_FOREGROUND_PATTERN.exec(ansi);
	const red = match?.[1];
	const green = match?.[2];
	const blue = match?.[3];
	if (red === undefined || green === undefined || blue === undefined) {
		return undefined;
	}
	return {
		r: Number.parseInt(red, 10),
		g: Number.parseInt(green, 10),
		b: Number.parseInt(blue, 10),
	};
}

function truecolorShimmerPrefix(color: WorkingStatusRgbColor): string {
	return `\x1b[1m\x1b[38;2;${color.r};${color.g};${color.b}m`;
}

type WorkingStatusShimmerPalette = {
	readonly name: string | undefined;
	readonly dimAnsi: string;
	readonly textAnsi: string;
	readonly highlight: WorkingStatusRgbColor;
	readonly base: WorkingStatusRgbColor;
	/** Escape of a character at intensity 0, which every character outside the shimmer band uses. */
	readonly restPrefix: string;
};

/**
 * Colors the shimmer of the working and hook rows. `frameShimmer()` reads the theme once per frame: a frame
 * styles all its characters synchronously, so the theme cannot change between them. The truecolor palette
 * parsed from the theme is kept while the values it is parsed from (theme name, `dim` and `text` escapes)
 * stay the same.
 */
export class WorkingStatusShimmer {
	private readonly theme: WorkingStatusShimmerTheme;
	private palette: WorkingStatusShimmerPalette | undefined;

	constructor(theme: WorkingStatusShimmerTheme) {
		this.theme = theme;
	}

	/** The shimmer of one frame: `text` at `intensity`, 0 outside the band and up to 1 at its center. */
	frameShimmer(): (text: string, intensity: number) => string {
		const theme = this.theme;
		if (theme.getColorMode() !== "truecolor") {
			return (text, intensity) => {
				if (intensity < 0.2) {
					return theme.fg("dim", text);
				}
				if (intensity < 0.6) {
					return theme.fg("text", text);
				}
				return theme.bold(theme.fg("text", text));
			};
		}
		const { highlight, base, restPrefix } = this.truecolorPalette();
		return (text, intensity) => {
			const prefix =
				intensity === 0
					? restPrefix
					: truecolorShimmerPrefix(blendWorkingStatusShimmerRgbColor(highlight, base, intensity * 0.9));
			return `${prefix}${text}\x1b[39m\x1b[22m`;
		};
	}

	private truecolorPalette(): WorkingStatusShimmerPalette {
		const name = this.theme.name;
		const dimAnsi = this.theme.getFgAnsi("dim");
		const textAnsi = this.theme.getFgAnsi("text");
		const cached = this.palette;
		if (cached !== undefined && cached.name === name && cached.dimAnsi === dimAnsi && cached.textAnsi === textAnsi) {
			return cached;
		}
		const lightTheme = name?.toLowerCase().includes("light") ?? false;
		const highlight =
			parseAnsiRgbForeground(dimAnsi) ??
			(lightTheme ? LIGHT_DEFAULT_WORKING_BASE_RGB : DARK_DEFAULT_WORKING_BASE_RGB);
		const base =
			parseAnsiRgbForeground(textAnsi) ??
			(lightTheme ? LIGHT_DEFAULT_WORKING_TEXT_RGB : DARK_DEFAULT_WORKING_TEXT_RGB);
		const restPrefix = truecolorShimmerPrefix(blendWorkingStatusShimmerRgbColor(highlight, base, 0));
		this.palette = { name, dimAnsi, textAnsi, highlight, base, restPrefix };
		return this.palette;
	}
}

export function formatWorkingStatusTextFrame(
	statusMessage: string,
	animationElapsedMs: number,
	style: WorkingStatusTextFrameStyle,
): string {
	const chars = Array.from(statusMessage);
	if (chars.length === 0) {
		return "";
	}

	const period = chars.length + WORKING_STATUS_MESSAGE_SHIMMER_PADDING * 2;
	const sweepProgress =
		((Math.max(0, animationElapsedMs) % WORKING_STATUS_MESSAGE_SHIMMER_SWEEP_MS) /
			WORKING_STATUS_MESSAGE_SHIMMER_SWEEP_MS) *
		period;

	return chars
		.map((char, index) => {
			if (char === " ") {
				return char;
			}
			const distance = Math.abs(index + WORKING_STATUS_MESSAGE_SHIMMER_PADDING - sweepProgress);
			if (distance > WORKING_STATUS_MESSAGE_SHIMMER_BAND_HALF_WIDTH) {
				if (style.shimmer) {
					return style.shimmer(char, 0);
				}
				return style.base(char);
			}

			const intensity = 0.5 * (1 + Math.cos(Math.PI * (distance / WORKING_STATUS_MESSAGE_SHIMMER_BAND_HALF_WIDTH)));
			if (style.shimmer) {
				return style.shimmer(char, intensity);
			}
			if (intensity < 0.2) {
				return style.base(char);
			}
			if (intensity < 0.6) {
				return style.glow(char);
			}
			return style.highlight(char);
		})
		.join("");
}

export function formatWorkingStatusMessageFrame(
	message: string,
	elapsedSeconds: number,
	interruptKey: string,
	animationElapsedMs: number,
	style: WorkingStatusMessageFrameStyle,
): string {
	const suffix = ` (${formatWorkingElapsedSeconds(elapsedSeconds)} • ${interruptKey} to interrupt)`;
	return `${formatWorkingStatusTextFrame(message, animationElapsedMs, style)}${style.suffix(suffix)}`;
}

export function formatToolHookStatusMessageFrame(
	hookName: ToolHookStatusHookName,
	statusMessage: string,
	elapsedSeconds: number,
	animationElapsedMs: number,
	style: WorkingStatusMessageFrameStyle,
): string {
	const label = `Running ${hookName} hook`;
	const statusSuffix = statusMessage ? `: ${statusMessage}` : "";
	const suffix = `${statusSuffix} (${formatWorkingElapsedSeconds(elapsedSeconds)})`;
	return `${formatWorkingStatusTextFrame(label, animationElapsedMs, style)}${style.suffix(suffix)}`;
}
