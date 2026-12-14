import { foregroundAnsi, indexedColor, rgbColor, type TerminalColorMode } from "@earendil-works/pi-tui";

/**
 * Working modes for the standalone composer.
 *
 * These are modes, not agents: the session keeps its single main agent and its skills, and a mode
 * only decides what, if anything, is attached to what the user typed. Keeping the mapping here -
 * pure data plus two functions - is what lets the keybinding, the footer and the submit path agree
 * without any of them owning the rules.
 */

export type AgentModeId = "hephaestus" | "sisyphus" | "prometheus" | "atlas";

export interface AgentMode {
	readonly id: AgentModeId;
	/** What the composer shows. */
	readonly label: string;
	/** Theme colour token for the label, so the four modes are told apart at a glance. */
	readonly color: "text" | "accent" | "warning" | "mdHeading";
	/** Attached to a submission when the user did not type it themselves. */
	readonly command?: string;
}

export const AGENT_MODES: readonly AgentMode[] = [
	{ id: "hephaestus", label: "Hephaestus", color: "text" },
	{ id: "sisyphus", label: "Sisyphus", color: "accent", command: "ulw" },
	{ id: "prometheus", label: "Prometheus", color: "mdHeading", command: "/ulw-plan" },
	{ id: "atlas", label: "Atlas", color: "warning", command: "/ulw-execute" },
];

export const DEFAULT_AGENT_MODE: AgentModeId = "hephaestus";

/**
 * Each mode owns a colour and a motion language, so the composer says which mode you are in even
 * when the label is out of sight. The shape of the animation decides the mood: breathing bars for
 * hands-on work, a marching block for orchestration, a travelling diamond for planning, chevrons
 * for execution. Frames are plain text so they survive any terminal.
 */
export interface ModeAnimation {
	/** One glyph string per frame; every frame has the same visible width. */
	readonly frames: readonly string[];
	/** Milliseconds between frames. */
	readonly intervalMs: number;
}

const ANIMATIONS: Record<AgentModeId, ModeAnimation> = {
	// Hephaestus: the 8-bar neural pulse, bars swelling symmetrically about a centre axis
	hephaestus: {
		frames: [],
		intervalMs: 100,
	},
	// Sisyphus: solid squares fading to a trail, a pixel gradient running light
	sisyphus: {
		frames: Array.from({ length: 5 }, (_, grown) => "▮".repeat(3 + grown) + " ".repeat(4 - grown)),
		intervalMs: 130,
	},
	// Prometheus: diamonds of alternating weight on a thin line, nodes on a graph
	prometheus: {
		frames: ["◆─◆─◆─◇", "◇─◆─◆─◆", "◆─◇─◆─◆", "◆─◆─◇─◆"],
		intervalMs: 210,
	},
	// Atlas: chevrons marching right, an execution cadence
	atlas: {
		frames: Array.from({ length: 5 }, (_, head) => "›".repeat(head) + "❯" + "›".repeat(4 - head)),
		intervalMs: 110,
	},
};

/** Hephaestus frames need the pulse class, which is declared below; fill it on first use. */
function animations(): Record<AgentModeId, ModeAnimation> {
	if (ANIMATIONS.hephaestus.frames.length === 0) {
		ANIMATIONS.hephaestus = { ...ANIMATIONS.hephaestus, frames: neuralPulseFrames() };
	}
	return ANIMATIONS;
}

/** 256-colour foreground per mode: the label and the animation share it. */
const COLOURS = {
	hephaestus: [141, 98, 97, 60, 60],
	sisyphus: [44, 37, 37, 30, 30, 23, 23],
	prometheus: [221, 179, 136, 94],
	atlas: [78, 72, 36, 29, 22],
} as const satisfies Record<AgentModeId, readonly [number, ...number[]]>;

export function colorFor(id: AgentModeId): number {
	return (COLOURS[id] ?? COLOURS[DEFAULT_AGENT_MODE])[0];
}

/** Frame at `tick`, wrapping so callers can pass a monotonically growing counter. */
export function animationFor(id: AgentModeId): {
	readonly frames: readonly string[];
	readonly intervalMs: number;
	frame(tick: number): string;
} {
	const all = animations();
	const animation = all[id] ?? all[DEFAULT_AGENT_MODE];
	return {
		frames: animation.frames,
		intervalMs: animation.intervalMs,
		frame: (tick: number) =>
			animation.frames[((tick % animation.frames.length) + animation.frames.length) % animation.frames.length]!,
	};
}

export function renderWorkingModeFrame(id: AgentModeId, elapsedMs: number): string {
	const animation = animationFor(id);
	const tick = Math.floor(elapsedMs / animation.intervalMs);
	const frame = animation.frame(tick);
	if (id === "hephaestus") return frame;
	const shades: readonly number[] = COLOURS[id];
	return [...frame].map((glyph, column) => {
		const cell = id === "prometheus" ? Math.floor(column / 2) : column;
		const distance = (cell - tick % shades.length + shades.length) % shades.length;
		return `\x1b[38;5;${shades[distance]}m${glyph}`;
	}).join(id === "atlas" ? " " : "") + "\x1b[39m";
}

export function findAgentMode(id: AgentModeId): AgentMode {
	return AGENT_MODES.find((mode) => mode.id === id) ?? AGENT_MODES[0]!;
}

/** Wraps around in both directions, so Tab never gets stuck at either end. */
export function cycleAgentMode(current: AgentModeId, direction: 1 | -1): AgentModeId {
	const index = AGENT_MODES.findIndex((mode) => mode.id === current);
	const from = index < 0 ? 0 : index;
	const next = (from + direction + AGENT_MODES.length) % AGENT_MODES.length;
	return AGENT_MODES[next]!.id;
}

/**
 * The text actually submitted for this turn.
 *
 * The command is attached only when the user did not type it: re-attaching `/ulw-plan` to a line
 * that already carries it would run the skill twice, which is the conflict this guards against.
 */
export function applyAgentMode(text: string, id: AgentModeId): string {
	const mode = findAgentMode(id);
	if (mode.command === undefined) return text;
	const trimmed = text.trimStart();
	if (trimmed.startsWith(mode.command) || trimmed.startsWith(`${mode.command} `)) return text;
	return `${mode.command} ${text}`;
}

/**
 * Neural pulse: eight fixed bars on a horizontal centre axis, each one a braille cell so the ink
 * sits symmetrically around the axis instead of hanging off a baseline. Height and brightness come
 * from the same amplitude, so the crest is both the tallest and the brightest cell, and the crest
 * travels right because neighbouring bars keep a fixed phase offset.
 *
 * Frames are computed from the clock on demand; whoever repaints asks for the current frame, which
 * keeps this class free of timers and of any dependency on the render loop.
 */
export class NeuralPulse {
	private readonly bars: number;
	private readonly periodMs: number;
	private readonly colour: readonly [number, number, number];
	private readonly background: readonly [number, number, number];
	private readonly shades?: readonly [number, ...number[]];

	constructor(options: {
		bars?: number;
		periodMs?: number;
		colour?: string;
		background?: string;
		shades?: readonly [number, ...number[]];
	} = {}) {
		this.bars = Math.max(1, Math.floor(options.bars ?? 8));
		this.periodMs = Math.max(100, options.periodMs ?? 1200);
		this.colourHex = options.colour ?? "#16CBD4";
		this.colour = NeuralPulse.hex(this.colourHex);
		this.background = NeuralPulse.hex(options.background ?? "#101319");
		this.shades = options.shades;
	}

	/** The hex the pulse was built with, so a caller can swap it when the mode changes. */
	readonly colourHex: string;

	/** Terminals that draw braille badly get the same shape in blocks. */
	render(atMs = Date.now(), colorMode: TerminalColorMode = "256color"): string {
		let out = "";
		for (let index = 0; index < this.bars; index += 1) {
			const phase = 2 * Math.PI * ((atMs % this.periodMs) / this.periodMs - index / this.bars);
			const amplitude = (Math.sin(phase) + 1) / 2;
			const brightness = 0.18 + amplitude * 0.82;
			const [r, g, b] = this.colour.map((channel, channelIndex) =>
				Math.round(this.background[channelIndex]! + (channel - this.background[channelIndex]!) * brightness),
			) as [number, number, number];
			const shade = this.shades?.[Math.round((1 - amplitude) * (this.shades.length - 1))];
			const color = shade === undefined ? rgbColor(r, g, b) : indexedColor(shade);
			out += `${foregroundAnsi(color, colorMode)}${amplitude > 0.55 ? "\u28ff" : "\u2836"}`;
		}
		return `${out}\u001b[39m`;
	}

	private static hex(value: string): [number, number, number] {
		const hex = value.replace(/^#/, "");
		if (!/^[0-9a-fA-F]{6}$/.test(hex)) return [22, 203, 212];
		return [
			Number.parseInt(hex.slice(0, 2), 16),
			Number.parseInt(hex.slice(2, 4), 16),
			Number.parseInt(hex.slice(4, 6), 16),
		];
	}
}

/** Twelve sampled frames of the 8-bar pulse: one 1.2 s period at ten frames a second. */
function neuralPulseFrames(): string[] {
	const pulse = new NeuralPulse({ shades: COLOURS.hephaestus });
	return Array.from({ length: 12 }, (_, step) => pulse.render((step * 1200) / 12));
}
