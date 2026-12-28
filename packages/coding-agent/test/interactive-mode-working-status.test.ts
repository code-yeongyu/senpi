import { describe, expect, test } from "vitest";
import { formatKeyText } from "../src/modes/interactive/components/keybinding-hints.ts";
import {
	blendWorkingStatusShimmerRgbColor,
	formatActiveToolWorkingLabel,
	formatToolHookStatusMessage,
	formatToolHookStatusMessageFrame,
	formatWorkingElapsedSeconds,
	formatWorkingStatusMessage,
	formatWorkingStatusMessageFrame,
	largeSessionWorkingStatusInterval,
	WorkingStatusShimmer,
	type WorkingStatusShimmerTheme,
} from "../src/modes/interactive/working-status.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("formatKeyText", () => {
	test("uses compact escape labels for status hints", () => {
		expect(formatKeyText("escape")).toBe("esc");
		expect(formatKeyText("escape", { capitalize: true })).toBe("Esc");
	});
});

describe("formatWorkingElapsedSeconds", () => {
	test("formats elapsed working time with padded larger units", () => {
		expect(formatWorkingElapsedSeconds(-1)).toBe("0s");
		expect(formatWorkingElapsedSeconds(7.9)).toBe("7s");
		expect(formatWorkingElapsedSeconds(59)).toBe("59s");
		expect(formatWorkingElapsedSeconds(60)).toBe("1m 00s");
		expect(formatWorkingElapsedSeconds(427)).toBe("7m 07s");
		expect(formatWorkingElapsedSeconds(3600)).toBe("1h 00m 00s");
		expect(formatWorkingElapsedSeconds(3667)).toBe("1h 01m 07s");
	});
});

describe("largeSessionWorkingStatusInterval", () => {
	test("preserves small-session animation and applies each large-session cadence", () => {
		expect(largeSessionWorkingStatusInterval(999, 32, 1_000)).toBe(32);
		expect(largeSessionWorkingStatusInterval(1000, 32, 1_000)).toBe(1_000);
		expect(largeSessionWorkingStatusInterval(10_000, 600, 60_000)).toBe(60_000);
	});
});

describe("formatWorkingStatusMessage", () => {
	test("combines message, elapsed time, and interrupt hint", () => {
		expect(formatWorkingStatusMessage("Working", 427, "esc")).toBe("Working (7m 07s • esc to interrupt)");
	});
});

describe("formatToolHookStatusMessage", () => {
	test("matches the Codex hook row wording with elapsed time", () => {
		expect(formatToolHookStatusMessage("PostToolUse", "matching project rules", 427)).toBe(
			"Running PostToolUse hook: matching project rules (7m 07s)",
		);
	});
});

describe("formatActiveToolWorkingLabel", () => {
	test("formats active tool working labels", () => {
		expect(formatActiveToolWorkingLabel("bash", { command: "npm run check -- --watch" })).toBe(
			"Running bash: npm run check -- --watch",
		);
		expect(formatActiveToolWorkingLabel("", {})).toBe("Running tool");

		const maliciousLabel = formatActiveToolWorkingLabel("\x1b[31mbash\x1b]0;owned\x07\nnext", {
			command: `printf '${"x".repeat(120)}'\nrm -rf /tmp/example`,
		});

		expect(maliciousLabel).toBe(`Running bash next: printf '${"x".repeat(50)}...`);
		expect(maliciousLabel.length).toBeLessThanOrEqual(80);
		expect(maliciousLabel).not.toMatch(/[\u001b\u0007\r\n]/);
	});
});

describe("blendWorkingStatusShimmerRgbColor", () => {
	test("matches codex highlight-to-base blend order", () => {
		const highlight = { r: 110, g: 120, b: 130 };
		const base = { r: 10, g: 20, b: 30 };

		expect(blendWorkingStatusShimmerRgbColor(highlight, base, 0)).toEqual(base);
		expect(blendWorkingStatusShimmerRgbColor(highlight, base, 0.25)).toEqual({ r: 35, g: 45, b: 55 });
		expect(blendWorkingStatusShimmerRgbColor(highlight, base, 1)).toEqual(highlight);
	});
});

describe("WorkingStatusShimmer", () => {
	type ThemeState = { name?: string; mode: string; ansi: Record<"dim" | "text", string> };

	const shimmerTheme = (state: ThemeState): WorkingStatusShimmerTheme => ({
		get name() {
			return state.name;
		},
		getColorMode: () => state.mode,
		getFgAnsi: (color) => state.ansi[color],
		fg: (color, text) => `${state.ansi[color]}${text}\x1b[39m`,
		bold: (text) => `\x1b[1m${text}\x1b[22m`,
	});
	const style = {
		base: (text: string) => `base(${text})`,
		glow: (text: string) => `glow(${text})`,
		highlight: (text: string) => `highlight(${text})`,
		suffix: (text: string) => `suffix(${text})`,
	};

	test("formats every frame like a theme read per character while the theme changes and time advances", () => {
		const state: ThemeState = {
			name: "dark",
			mode: "truecolor",
			ansi: { dim: "\x1b[38;2;102;102;102m", text: "\x1b[38;2;229;229;231m" },
		};
		const theme = shimmerTheme(state);
		const reused = new WorkingStatusShimmer(theme);
		const frames = (shimmer: () => (text: string, intensity: number) => string) =>
			[0, 250, 1_000, 1_999, 4_321].map((elapsedMs) =>
				formatWorkingStatusMessageFrame("Running read: src/index.ts", 12, "esc", elapsedMs, {
					...style,
					shimmer: shimmer(),
				}),
			);
		const themeChanges: Array<[string, () => void]> = [
			["dim color", () => Object.assign(state, { ansi: { ...state.ansi, dim: "\x1b[38;2;80;90;100m" } })],
			["text color", () => Object.assign(state, { ansi: { ...state.ansi, text: "\x1b[38;2;17;17;17m" } })],
			[
				"light theme without RGB escapes",
				() =>
					Object.assign(state, {
						name: "solarized-light",
						ansi: { dim: "\x1b[38;5;242m", text: "\x1b[38;5;252m" },
					}),
			],
			["theme name alone", () => Object.assign(state, { name: "solarized-dark" })],
			["256-color mode", () => Object.assign(state, { mode: "256color" })],
			["truecolor mode again", () => Object.assign(state, { mode: "truecolor" })],
		];

		let previous = frames(() => reused.frameShimmer());
		for (const [name, change] of themeChanges) {
			change();
			const current = frames(() => reused.frameShimmer());

			expect(current, name).not.toEqual(previous);
			expect(current, name).toEqual(
				frames(() => (text, intensity) => new WorkingStatusShimmer(theme).frameShimmer()(text, intensity)),
			);
			previous = current;
		}
	});

	test("colors a truecolor cell bold in the blend of the theme's dim and text colors", () => {
		const shimmer = new WorkingStatusShimmer(
			shimmerTheme({
				name: "dark",
				mode: "truecolor",
				ansi: { dim: "\x1b[38;2;110;120;130m", text: "\x1b[38;2;10;20;30m" },
			}),
		).frameShimmer();

		expect(shimmer("x", 0)).toBe("\x1b[1m\x1b[38;2;10;20;30mx\x1b[39m\x1b[22m");
		expect(shimmer("x", 1)).toBe("\x1b[1m\x1b[38;2;100;110;120mx\x1b[39m\x1b[22m");
	});
});

describe("formatWorkingStatusMessageFrame", () => {
	test("animates only the working text without changing its plain text", () => {
		const style = {
			base: (text: string) => `\x1b[2m${text}\x1b[22m`,
			glow: (text: string) => `\x1b[37m${text}\x1b[39m`,
			highlight: (text: string) => `\x1b[1m${text}\x1b[22m`,
			suffix: (text: string) => `\x1b[90m${text}\x1b[39m`,
		};

		const firstFrame = formatWorkingStatusMessageFrame("Working", 427, "esc", 0, style);
		const nextFrame = formatWorkingStatusMessageFrame("Working", 427, "esc", 1_000, style);
		const fixedSuffix = "\x1b[90m (7m 07s • esc to interrupt)\x1b[39m";

		expect(stripAnsi(firstFrame)).toBe("Working (7m 07s • esc to interrupt)");
		expect(stripAnsi(nextFrame)).toBe("Working (7m 07s • esc to interrupt)");
		expect(firstFrame.endsWith(fixedSuffix)).toBe(true);
		expect(nextFrame.endsWith(fixedSuffix)).toBe(true);
		expect(firstFrame.slice(0, -fixedSuffix.length)).not.toBe(nextFrame.slice(0, -fixedSuffix.length));
	});

	test("uses a two second shimmer sweep", () => {
		const style = {
			base: (text: string) => `base(${text})`,
			glow: (text: string) => `glow(${text})`,
			highlight: (text: string) => `highlight(${text})`,
			suffix: (text: string) => `suffix(${text})`,
		};

		const firstFrame = formatWorkingStatusMessageFrame("Working", 0, "esc", 0, style);
		const halfwayFrame = formatWorkingStatusMessageFrame("Working", 0, "esc", 1_000, style);
		const nextSweepFrame = formatWorkingStatusMessageFrame("Working", 0, "esc", 2_000, style);

		expect(halfwayFrame).not.toBe(firstFrame);
		expect(nextSweepFrame).toBe(firstFrame);
	});

	test("allows continuous shimmer styling for smooth fade bands", () => {
		const intensities: number[] = [];
		const style = {
			base: (text: string) => `base(${text})`,
			glow: (text: string) => `glow(${text})`,
			highlight: (text: string) => `highlight(${text})`,
			shimmer: (text: string, intensity: number) => {
				intensities.push(intensity);
				return `${text}:${intensity.toFixed(3)}`;
			},
			suffix: (text: string) => `suffix(${text})`,
		};

		const frame = formatWorkingStatusMessageFrame("Working", 0, "esc", 1_000, style);

		expect(stripAnsi(frame)).toContain("suffix( (0s • esc to interrupt))");
		expect(intensities.length).toBe("Working".length);
		expect(intensities.some((intensity) => intensity > 0 && intensity < 1)).toBe(true);
	});

	test("animates answering text with stable plain text", () => {
		const style = {
			base: (text: string) => `\x1b[2m${text}\x1b[22m`,
			glow: (text: string) => `\x1b[37m${text}\x1b[39m`,
			highlight: (text: string) => `\x1b[1m${text}\x1b[22m`,
			suffix: (text: string) => `\x1b[90m${text}\x1b[39m`,
		};

		const firstFrame = formatWorkingStatusMessageFrame("Answering", 7, "esc", 0, style);
		const nextFrame = formatWorkingStatusMessageFrame("Answering", 7, "esc", 1_000, style);

		expect(stripAnsi(firstFrame)).toBe("Answering (7s • esc to interrupt)");
		expect(stripAnsi(nextFrame)).toBe("Answering (7s • esc to interrupt)");
		expect(firstFrame).not.toBe(nextFrame);
	});
});

describe("formatToolHookStatusMessageFrame", () => {
	test("animates only the running hook label without changing plain text", () => {
		const style = {
			base: (text: string) => `\x1b[2m${text}\x1b[22m`,
			glow: (text: string) => `\x1b[37m${text}\x1b[39m`,
			highlight: (text: string) => `\x1b[1m${text}\x1b[22m`,
			suffix: (text: string) => `\x1b[90m${text}\x1b[39m`,
		};

		const firstFrame = formatToolHookStatusMessageFrame("PostToolUse", "matching project rules", 427, 0, style);
		const nextFrame = formatToolHookStatusMessageFrame("PostToolUse", "matching project rules", 427, 1_000, style);
		const fixedSuffix = "\x1b[90m: matching project rules (7m 07s)\x1b[39m";

		expect(stripAnsi(firstFrame)).toBe("Running PostToolUse hook: matching project rules (7m 07s)");
		expect(stripAnsi(nextFrame)).toBe("Running PostToolUse hook: matching project rules (7m 07s)");
		expect(firstFrame.endsWith(fixedSuffix)).toBe(true);
		expect(nextFrame.endsWith(fixedSuffix)).toBe(true);
		expect(firstFrame.slice(0, -fixedSuffix.length)).not.toBe(nextFrame.slice(0, -fixedSuffix.length));
	});
});
