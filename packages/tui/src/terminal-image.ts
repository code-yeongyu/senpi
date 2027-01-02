import { execSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type { TerminalColorMode } from "./colors.ts";
import {
	type DetectedTerminalCapabilities,
	detectTerminalCapabilities,
	type ImageProtocol,
	isVsCodeTerminal,
	type TerminalCapabilities,
} from "./terminal-capabilities.ts";
import { sanitizeTerminalLabel, shortenImagePath } from "./terminal-text.ts";
import { decideTmuxImageCapability, isRexTermName, parseTmuxKittyTerminalOverride } from "./tmux-image-capability.ts";
import { probeTmuxImageState } from "./tmux-image-probe.ts";
import { isOldWindowsWezTerm, WEZTERM_WINDOWS_IMAGES_HINT } from "./wezterm-windows-images.ts";

export type { ImageProtocol, TerminalCapabilities } from "./terminal-capabilities.ts";
export { outerKittyGraphicsMode } from "./terminal-capabilities.ts";

export interface TmuxPassthroughState {
	allowPassthrough: "off" | "on" | "all";
	clientTermname: string;
	cellWidthPx?: number;
	cellHeightPx?: number;
}

export interface CellDimensions {
	widthPx: number;
	heightPx: number;
}

export interface ImageDimensions {
	widthPx: number;
	heightPx: number;
}

export interface ImageRenderOptions {
	maxWidthCells?: number;
	maxHeightCells?: number;
	preserveAspectRatio?: boolean;
	/** Kitty image ID. If provided, reuses/replaces existing image with this ID. */
	imageId?: number;
	/** Whether Kitty should apply its default cursor movement after placement. */
	moveCursor?: boolean;
	/**
	 * The pixels the image is laid out for, when they are not its own: a preview is given the cells of the picture it
	 * was made from. The image's own pixels still say what a terminal decodes and where a crop cuts it.
	 */
	layoutDimensions?: ImageDimensions;
}

const cachedCapabilities: {
	regularScreens: number;
	detected?: TerminalCapabilities;
	explicit?: TerminalCapabilities;
} = { regularScreens: 0 };

/** Tool renderers also consult capabilities outside a frame, while building their image components. */
export function activateRegularImages(): () => void {
	if (++cachedCapabilities.regularScreens === 1) cachedCapabilities.detected = undefined;
	return () => {
		if (--cachedCapabilities.regularScreens === 0) cachedCapabilities.detected = undefined;
	};
}

let capabilityOverrides: Partial<TerminalCapabilities> = {};
// Answer of the TUI's Kitty graphics probe, recorded once per process. It
// outlives cachedCapabilities because focus events reset that cache and
// re-detect from the environment (senpi #3698).
let probedImageProtocol: ImageProtocol | undefined;

// Default cell dimensions - updated by TUI when terminal responds to query
let cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 };

export function getCellDimensions(): CellDimensions {
	return cellDimensions;
}

export function setCellDimensions(dims: CellDimensions): void {
	cellDimensions = dims;
}

function probeTmuxHyperlinks(): boolean {
	try {
		const termfeatures = execSync("tmux display-message -p '#{client_termfeatures}'", {
			encoding: "utf8",
			timeout: 250,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return termfeatures
			.split(",")
			.map((feature) => feature.trim())
			.includes("hyperlinks");
	} catch {
		return false;
	}
}

function detectCapabilitiesFromEnvironment(
	tmuxForwardsHyperlink: () => boolean,
	allowPlaceholders: boolean,
): TerminalCapabilities {
	const termProgram = process.env.TERM_PROGRAM?.toLowerCase() || "";
	const terminalEmulator = process.env.TERMINAL_EMULATOR?.toLowerCase() || "";
	const term = process.env.TERM?.toLowerCase() || "";
	const colorTerm = process.env.COLORTERM?.toLowerCase() || "";
	const hasTrueColorHint = colorTerm === "truecolor" || colorTerm === "24bit" || term.endsWith("-direct");
	const isWindowsConsole = process.platform === "win32";

	// Placeholder IDs are encoded in 24-bit foreground colors; a quantizing client loses the image.
	if (process.env.TMUX || term.startsWith("tmux")) {
		if (allowPlaceholders && process.env.TMUX) {
			const state = probeTmuxImageState();
			const decision = decideTmuxImageCapability(
				state,
				parseTmuxKittyTerminalOverride(process.env.PI_TUI_TMUX_KITTY_TERMINAL),
			);
			if (decision.enabled && decision.terminal === "kitty" && state.rgb) {
				if (state.cellDimensions) setCellDimensions(state.cellDimensions);
				return {
					images: "kitty",
					trueColor: hasTrueColorHint,
					hyperlinks: state.hyperlinks,
					tmuxPassthrough: true,
					kittyUnicodePlaceholders: true,
				};
			}
			return { images: null, trueColor: hasTrueColorHint, hyperlinks: state.hyperlinks };
		}
		return { images: null, trueColor: hasTrueColorHint, hyperlinks: tmuxForwardsHyperlink() };
	}

	// screen does not forward OSC 8 hyperlinks, so keep them off there.
	if (term.startsWith("screen")) {
		return { images: null, trueColor: hasTrueColorHint, hyperlinks: false };
	}

	if (process.env.KITTY_WINDOW_ID || termProgram === "kitty") {
		// Kitty added Unicode placeholders in 0.28. Most native sessions omit the version.
		const version = /^0\.(\d+)/.exec(process.env.TERM_PROGRAM_VERSION ?? "");
		const native = termProgram === "kitty" || (!termProgram && term === "xterm-kitty");
		if (allowPlaceholders && native && (!version || Number(version[1]) >= 28)) {
			return { images: "kitty", trueColor: true, hyperlinks: true, kittyUnicodePlaceholders: true };
		}
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (termProgram === "ghostty" || term.includes("ghostty") || process.env.GHOSTTY_RESOURCES_DIR) {
		// A DoriTerm pane names itself Ghostty and never rewrites rows in its scrollback: only placeholder cells can take
		// a picture that arrives after they scrolled away (#10187).
		if (allowPlaceholders && process.env.HC_TERMINAL_ID) {
			return { images: "kitty", trueColor: true, hyperlinks: true, kittyUnicodePlaceholders: true };
		}
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (termProgram === "rex" || isRexTermName(term)) {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (process.env.WEZTERM_PANE || termProgram === "wezterm") {
		return isOldWindowsWezTerm(process.env.TERM_PROGRAM_VERSION, process.platform)
			? { images: null, trueColor: true, hyperlinks: true, imageHint: WEZTERM_WINDOWS_IMAGES_HINT }
			: { images: "kitty", trueColor: true, hyperlinks: true };
	}

	// Warp supports the Kitty graphics protocol and OSC 8 hyperlinks.
	if (termProgram === "warpterminal" || process.env.WARP_SESSION_ID || process.env.WARP_TERMINAL_SESSION_UUID) {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (process.env.ITERM_SESSION_ID || termProgram === "iterm.app") {
		return { images: "iterm2", trueColor: true, hyperlinks: true };
	}

	if (process.env.WT_SESSION) {
		return { images: null, trueColor: true, hyperlinks: true };
	}

	if (termProgram === "alacritty" || termProgram === "zed") {
		return { images: null, trueColor: true, hyperlinks: true };
	}

	if (terminalEmulator === "jetbrains-jediterm") {
		return { images: null, trueColor: true, hyperlinks: false };
	}

	// herdr panes: the environment says nothing about the outer terminal's graphics support, and herdr
	// itself leaks graphics sequences when the outer terminal cannot render them. Detection defers to
	// the TUI's Kitty graphics probe and latches its answer (senpi #3698).
	if (termProgram === "herdr" || process.env.HERDR_ENV === "1") {
		return {
			images: probedImageProtocol ?? null,
			trueColor: hasTrueColorHint,
			hyperlinks: false,
			...(probedImageProtocol === undefined ? { imageProbe: "kitty" as const } : {}),
		};
	}

	// After every other terminal: the VS Code marker is inherited by terminals started from VS Code (#2826).
	if (isVsCodeTerminal(process.env)) {
		return { images: null, trueColor: true, hyperlinks: true };
	}

	// Windows Terminal does not always set WT_SESSION, for example when it hosts
	// a cmd.exe launched directly from Win+R. Modern Windows consoles support
	// truecolor; keep hyperlinks off unless we positively detected support above.
	if (isWindowsConsole) {
		return { images: null, trueColor: true, hyperlinks: false };
	}

	// Unknown terminal: be conservative. OSC 8 is rendered invisibly as "just
	// text" on terminals that swallow it, which means the URL disappears from
	// the rendered output. Default to the legacy `text (url)` behavior unless we
	// have positively identified a hyperlink-capable terminal above.
	return { images: null, trueColor: hasTrueColorHint, hyperlinks: false };
}

function parseBooleanCapabilityOverride(value: string | undefined): boolean | undefined {
	return value === "1" ? true : value === "0" ? false : undefined;
}

/** Record the TUI probe's answer for probe-requesting terminals. `undefined` re-arms the probe. */
export function setProbedImageProtocol(protocol: ImageProtocol | undefined): void {
	if (probedImageProtocol === protocol) return;
	probedImageProtocol = protocol;
	resetCapabilitiesCache();
}

// The hint explains why detection turned images off; an explicit image choice makes it wrong. The
// probe flag is stripped for the same reason: an explicit choice settles the question, no probe needed.
function withoutImageHint<T extends TerminalCapabilities>(caps: T): Omit<T, "imageHint" | "imageProbe"> {
	const { imageHint: _imageHint, imageProbe: _imageProbe, ...rest } = caps;
	return rest;
}

/** What PI_IMAGE_PROTOCOL asks for: a protocol, null for none, undefined when it says nothing. */
function imagesAskedForByEnvironment(): ImageProtocol | null | undefined {
	const imageProtocol = process.env.PI_IMAGE_PROTOCOL?.toLowerCase();
	return imageProtocol === "kitty" || imageProtocol === "iterm2"
		? imageProtocol
		: imageProtocol === "none" || imageProtocol === "0"
			? null
			: undefined;
}

/**
 * True when this terminal draws no images for the rest of the run, so nothing has to be kept for a picture: images
 * are turned off by a setting or the environment, or the terminal has no image protocol. False while they are off
 * only for now: set aside by a fullscreen renderer (`setCapabilities`), or inside tmux or herdr, where what a pane
 * can show changes with the screen in use, the pane's visibility and the answer to a probe.
 */
export function imagesStayOff(): boolean {
	if (getCapabilities().images) return false;
	const asked = capabilityOverrides.images !== undefined ? capabilityOverrides.images : imagesAskedForByEnvironment();
	if (asked !== undefined) return asked === null;
	const termProgram = process.env.TERM_PROGRAM?.toLowerCase();
	if (process.env.TMUX || process.env.TERM?.toLowerCase().startsWith("tmux")) return false;
	if (termProgram === "herdr" || process.env.HERDR_ENV === "1") return false;
	return detectCapabilitiesFromEnvironment(() => false, false).images === null;
}

export function detectCapabilities(
	tmuxForwardsHyperlink?: () => boolean,
	tmuxPassthroughState?: () => TmuxPassthroughState,
): DetectedTerminalCapabilities {
	if (!tmuxForwardsHyperlink || !tmuxPassthroughState) {
		const hyperlinks = parseBooleanCapabilityOverride(process.env.PI_HYPERLINKS);
		const images = imagesAskedForByEnvironment();
		const requested = capabilityOverrides.images === undefined ? images : capabilityOverrides.images;
		const allowPlaceholders =
			cachedCapabilities.regularScreens > 0 &&
			(requested === undefined || requested === "kitty") &&
			!process.env.HERDR_ENV &&
			!process.env.STY &&
			!process.env.ZELLIJ;
		const detected = detectCapabilitiesFromEnvironment(
			hyperlinks === undefined ? probeTmuxHyperlinks : () => hyperlinks,
			allowPlaceholders,
		);
		const trueColor = parseBooleanCapabilityOverride(process.env.PI_TRUE_COLOR);
		return {
			...(images !== undefined ? withoutImageHint(detected) : detected),
			...(images !== undefined ? { images } : {}),
			...(trueColor !== undefined ? { trueColor } : {}),
			...(hyperlinks !== undefined ? { hyperlinks } : {}),
		} as DetectedTerminalCapabilities;
	}

	const legacy = tmuxPassthroughState();
	const hyperlinks = tmuxForwardsHyperlink();
	const detected = detectTerminalCapabilities(
		{ ...process.env, TMUX: process.env.TMUX ?? "compat,0,0" },
		process.platform,
		() =>
			[
				"3.4",
				legacy.allowPassthrough,
				"on",
				"1",
				"1",
				"1",
				legacy.clientTermname,
				legacy.cellWidthPx ?? "",
				legacy.cellHeightPx ?? "",
				hyperlinks ? "hyperlinks" : "",
			].join("|"),
	);
	if (detected.cellDimensions) setCellDimensions(detected.cellDimensions);
	return { ...detected, hyperlinks };
}

export function getCapabilities(): TerminalCapabilities {
	if (cachedCapabilities.explicit) return cachedCapabilities.explicit;
	if (!cachedCapabilities.detected) {
		const hyperlinks = capabilityOverrides.hyperlinks;
		const detected = detectCapabilities(hyperlinks === undefined ? undefined : () => hyperlinks);
		cachedCapabilities.detected = {
			...(capabilityOverrides.images !== undefined ? withoutImageHint(detected) : detected),
			...capabilityOverrides,
		};
	}
	return cachedCapabilities.detected;
}

export function getTerminalColorMode(capabilities: TerminalCapabilities = getCapabilities()): TerminalColorMode {
	return capabilities.trueColor ? "truecolor" : "256color";
}

export function resetCapabilitiesCache(): void {
	cachedCapabilities.detected = undefined;
	cachedCapabilities.explicit = undefined;
}

/** Override selected auto-detected capabilities. */
export function setCapabilityOverrides(overrides: Partial<TerminalCapabilities>): void {
	if (
		capabilityOverrides.images === overrides.images &&
		capabilityOverrides.trueColor === overrides.trueColor &&
		capabilityOverrides.hyperlinks === overrides.hyperlinks &&
		capabilityOverrides.imageHint === overrides.imageHint
	) {
		return;
	}
	capabilityOverrides = { ...overrides };
	resetCapabilitiesCache();
}

/** Override the cached capabilities. Useful in tests to exercise both code paths. */
export function setCapabilities(caps: TerminalCapabilities): void {
	cachedCapabilities.explicit = caps;
}

const KITTY_PREFIX = "\x1b_G";
const ITERM2_PREFIX = "\x1b]1337;File=";

/**
 * Wrap an escape sequence in a tmux DCS passthrough envelope so tmux forwards
 * it verbatim to the outer terminal (requires `allow-passthrough`). Every ESC
 * inside the payload must be doubled per the tmux protocol.
 */
export function wrapTmuxPassthrough(sequence: string): string {
	return `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
}

export function isImageLine(line: string): boolean {
	// Fast path: sequence at line start (single-row images)
	if (line.startsWith(KITTY_PREFIX) || line.startsWith(ITERM2_PREFIX)) {
		return true;
	}
	// Slow path: sequence elsewhere (multi-row images have cursor-up prefix)
	return line.includes(KITTY_PREFIX) || line.includes(ITERM2_PREFIX);
}

/**
 * Generate a random image ID for Kitty graphics protocol.
 * Uses random IDs to avoid collisions between different module instances
 * (e.g., main app vs extensions).
 */
export function allocateImageId(): number {
	// Konsole parses Kitty IDs as signed 32-bit integers and treats overflow as zero.
	return Math.floor(Math.random() * 0x7fffffff) + 1;
}

export function encodeKitty(
	base64Data: string,
	options: {
		columns?: number;
		rows?: number;
		imageId?: number;
		/** Whether Kitty should apply its default cursor movement after placement. Default: true. */
		moveCursor?: boolean;
		/**
		 * Create a virtual placement (`U=1`) for Unicode placeholders instead of
		 * placing the image at the cursor. The image is only shown where
		 * placeholder cells (see {@link buildKittyPlaceholderRow}) are printed.
		 */
		virtual?: boolean;
	} = {},
): string {
	const CHUNK_SIZE = 4096;

	const params: string[] = ["a=T", "f=100", "q=2"];

	if (options.virtual) params.push("U=1");
	else if (options.moveCursor === false) params.push("C=1");
	if (options.columns) params.push(`c=${options.columns}`);
	if (options.rows) params.push(`r=${options.rows}`);
	if (options.imageId) params.push(`i=${options.imageId}`);

	const chunks: string[] = [];

	if (base64Data.length <= CHUNK_SIZE) {
		chunks.push(`\x1b_G${params.join(",")};${base64Data}\x1b\\`);
	} else {
		let offset = 0;
		let isFirst = true;

		while (offset < base64Data.length) {
			const chunk = base64Data.slice(offset, offset + CHUNK_SIZE);
			const isLast = offset + CHUNK_SIZE >= base64Data.length;

			if (isFirst) {
				chunks.push(`\x1b_G${params.join(",")},m=1;${chunk}\x1b\\`);
				isFirst = false;
			} else if (isLast) {
				chunks.push(`\x1b_Gm=0;${chunk}\x1b\\`);
			} else {
				chunks.push(`\x1b_Gm=1;${chunk}\x1b\\`);
			}

			offset += CHUNK_SIZE;
		}
	}

	// Under tmux passthrough every APC chunk must be wrapped individually so
	// tmux forwards each one as its own DCS envelope.
	if (getCapabilities().tmuxPassthrough) {
		return chunks.map(wrapTmuxPassthrough).join("");
	}

	return chunks.join("");
}

/**
 * Placeholder codepoint for Kitty Unicode placements (U+10EEEE). Each cell of
 * a virtual placement is this character with combining diacritics encoding the
 * row/column and the foreground color encoding the image ID.
 */
const KITTY_PLACEHOLDER = String.fromCodePoint(0x10eeee);

/**
 * Row/column index diacritics from the Kitty graphics protocol
 * (rowcolumn-diacritics.txt): diacritic at index N encodes row/column N.
 */
const KITTY_PLACEHOLDER_DIACRITICS: readonly number[] = [
	0x0305, 0x030d, 0x030e, 0x0310, 0x0312, 0x033d, 0x033e, 0x033f, 0x0346, 0x034a, 0x034b, 0x034c, 0x0350, 0x0351,
	0x0352, 0x0357, 0x035b, 0x0363, 0x0364, 0x0365, 0x0366, 0x0367, 0x0368, 0x0369, 0x036a, 0x036b, 0x036c, 0x036d,
	0x036e, 0x036f, 0x0483, 0x0484, 0x0485, 0x0486, 0x0487, 0x0592, 0x0593, 0x0594, 0x0595, 0x0597, 0x0598, 0x0599,
	0x059c, 0x059d, 0x059e, 0x059f, 0x05a0, 0x05a1, 0x05a8, 0x05a9, 0x05ab, 0x05ac, 0x05af, 0x05c4, 0x0610, 0x0611,
	0x0612, 0x0613, 0x0614, 0x0615, 0x0616, 0x0617, 0x0657, 0x0658, 0x0659, 0x065a, 0x065b, 0x065d, 0x065e, 0x06d6,
	0x06d7, 0x06d8, 0x06d9, 0x06da, 0x06db, 0x06dc, 0x06df, 0x06e0, 0x06e1, 0x06e2, 0x06e4, 0x06e7, 0x06e8, 0x06eb,
	0x06ec, 0x0730, 0x0732, 0x0733, 0x0735, 0x0736, 0x073a, 0x073d, 0x073f, 0x0740, 0x0741, 0x0743, 0x0745, 0x0747,
	0x0749, 0x074a, 0x07eb, 0x07ec, 0x07ed, 0x07ee, 0x07ef, 0x07f0, 0x07f1, 0x07f3, 0x0816, 0x0817, 0x0818, 0x0819,
	0x081b, 0x081c, 0x081d, 0x081e, 0x081f, 0x0820, 0x0821, 0x0822, 0x0823, 0x0825, 0x0826, 0x0827, 0x0829, 0x082a,
	0x082b, 0x082c, 0x082d, 0x0951, 0x0953, 0x0954, 0x0f82, 0x0f83, 0x0f86, 0x0f87, 0x135d, 0x135e, 0x135f, 0x17dd,
	0x193a, 0x1a17, 0x1a75, 0x1a76, 0x1a77, 0x1a78, 0x1a79, 0x1a7a, 0x1a7b, 0x1a7c, 0x1b6b, 0x1b6d, 0x1b6e, 0x1b6f,
	0x1b70, 0x1b71, 0x1b72, 0x1b73, 0x1cd0, 0x1cd1, 0x1cd2, 0x1cda, 0x1cdb, 0x1ce0, 0x1dc0, 0x1dc1, 0x1dc3, 0x1dc4,
	0x1dc5, 0x1dc6, 0x1dc7, 0x1dc8, 0x1dc9, 0x1dcb, 0x1dcc, 0x1dd1, 0x1dd2, 0x1dd3, 0x1dd4, 0x1dd5, 0x1dd6, 0x1dd7,
	0x1dd8, 0x1dd9, 0x1dda, 0x1ddb, 0x1ddc, 0x1ddd, 0x1dde, 0x1ddf, 0x1de0, 0x1de1, 0x1de2, 0x1de3, 0x1de4, 0x1de5,
	0x1de6, 0x1dfe, 0x20d0, 0x20d1, 0x20d4, 0x20d5, 0x20d6, 0x20d7, 0x20db, 0x20dc, 0x20e1, 0x20e7, 0x20e9, 0x20f0,
	0x2cef, 0x2cf0, 0x2cf1, 0x2de0, 0x2de1, 0x2de2, 0x2de3, 0x2de4, 0x2de5, 0x2de6, 0x2de7, 0x2de8, 0x2de9, 0x2dea,
	0x2deb, 0x2dec, 0x2ded, 0x2dee, 0x2def, 0x2df0, 0x2df1, 0x2df2, 0x2df3, 0x2df4, 0x2df5, 0x2df6, 0x2df7, 0x2df8,
	0x2df9, 0x2dfa, 0x2dfb, 0x2dfc, 0x2dfd, 0x2dfe, 0x2dff, 0xa66f, 0xa67c, 0xa67d, 0xa6f0, 0xa6f1, 0xa8e0, 0xa8e1,
	0xa8e2, 0xa8e3, 0xa8e4, 0xa8e5, 0xa8e6, 0xa8e7, 0xa8e8, 0xa8e9, 0xa8ea, 0xa8eb, 0xa8ec, 0xa8ed, 0xa8ee, 0xa8ef,
	0xa8f0, 0xa8f1, 0xaab0, 0xaab2, 0xaab3, 0xaab7, 0xaab8, 0xaabe, 0xaabf, 0xaac1, 0xfe20, 0xfe21, 0xfe22, 0xfe23,
	0xfe24, 0xfe25, 0xfe26, 0x10a0f, 0x10a38, 0x1d185, 0x1d186, 0x1d187, 0x1d188, 0x1d189, 0x1d1aa, 0x1d1ab, 0x1d1ac,
	0x1d1ad, 0x1d242, 0x1d243, 0x1d244,
];

/** Maximum rows/columns addressable by Kitty Unicode placeholder diacritics. */
export const KITTY_PLACEHOLDER_MAX = KITTY_PLACEHOLDER_DIACRITICS.length;

/**
 * Build one row of Kitty Unicode placeholder cells for a virtual placement.
 * The foreground color carries the low 24 bits of the image ID; the third
 * diacritic carries the high byte when present. Placeholder cells are plain
 * text (1 column each), so tmux and the TUI treat them like any other line.
 */
export function buildKittyPlaceholderRow(imageId: number, row: number, columns: number): string {
	const rowDiacritic = String.fromCodePoint(KITTY_PLACEHOLDER_DIACRITICS[Math.min(row, KITTY_PLACEHOLDER_MAX - 1)]);
	const idHighByte = (imageId >>> 24) & 0xff;
	const idDiacritic = idHighByte > 0 ? String.fromCodePoint(KITTY_PLACEHOLDER_DIACRITICS[idHighByte]) : "";
	const r = (imageId >>> 16) & 0xff;
	const g = (imageId >>> 8) & 0xff;
	const b = imageId & 0xff;

	let cells = "";
	for (let column = 0; column < columns; column++) {
		const columnDiacritic = String.fromCodePoint(
			KITTY_PLACEHOLDER_DIACRITICS[Math.min(column, KITTY_PLACEHOLDER_MAX - 1)],
		);
		cells += KITTY_PLACEHOLDER + rowDiacritic + columnDiacritic + idDiacritic;
	}
	return `\x1b[38;2;${r};${g};${b}m${cells}\x1b[39m`;
}

/** Every row of a virtual placement's placeholder cells: the picture shows in them once its data is uploaded. */
export function buildKittyPlaceholderRows(imageId: number, { columns, rows }: ImageCellSize): string[] {
	return Array.from({ length: rows }, (_, row) => buildKittyPlaceholderRow(imageId, row, columns));
}

/** Splits the first row of a virtual placement into its upload and its placeholder cells; undefined for other lines. */
export function splitKittyVirtualUpload(line: string): { upload: string; cells: string } | undefined {
	if (!isImageLine(line)) return undefined;
	const end = line.lastIndexOf("\x1b\\") + 2;
	const cells = line.slice(end);
	return cells.includes(KITTY_PLACEHOLDER) ? { upload: line.slice(0, end), cells } : undefined;
}

/**
 * Delete a Kitty graphics image by ID.
 * Uses uppercase 'I' to also free the image data.
 */
export function deleteKittyImage(imageId: number): string {
	const sequence = `\x1b_Ga=d,d=I,i=${imageId},q=2\x1b\\`;
	return getCapabilities().tmuxPassthrough ? wrapTmuxPassthrough(sequence) : sequence;
}

/**
 * Delete visible Kitty placements for an image ID while retaining uploaded image data in the terminal.
 */
export function deleteKittyImagePlacement(imageId: number): string {
	const sequence = `\x1b_Ga=d,d=i,i=${imageId},q=2\x1b\\`;
	return getCapabilities().tmuxPassthrough ? wrapTmuxPassthrough(sequence) : sequence;
}

/**
 * Delete all visible Kitty graphics images.
 * Uses uppercase 'A' to also free the image data.
 */
export function deleteAllKittyImages(): string {
	const sequence = "\x1b_Ga=d,d=A,q=2\x1b\\";
	return getCapabilities().tmuxPassthrough ? wrapTmuxPassthrough(sequence) : sequence;
}

/** Delete all visible Kitty placements while retaining their uploaded image data. */
export function deleteAllKittyPlacements(): string {
	const sequence = "\x1b_Ga=d,d=a,q=2\x1b\\";
	return getCapabilities().tmuxPassthrough ? wrapTmuxPassthrough(sequence) : sequence;
}

export function encodeITerm2(
	base64Data: string,
	options: {
		width?: number | string;
		height?: number | string;
		name?: string;
		preserveAspectRatio?: boolean;
		inline?: boolean;
	} = {},
): string {
	const params: string[] = [
		`inline=${options.inline !== false ? 1 : 0}`,
		`size=${Buffer.byteLength(base64Data, "base64")}`,
	];

	if (options.width !== undefined) params.push(`width=${options.width}`);
	if (options.height !== undefined) params.push(`height=${options.height}`);
	if (options.name) {
		const nameBase64 = Buffer.from(options.name).toString("base64");
		params.push(`name=${nameBase64}`);
	}
	if (options.preserveAspectRatio === false) {
		params.push("preserveAspectRatio=0");
	}

	return `\x1b]1337;File=${params.join(";")}:${base64Data}\x07`;
}

export interface ImageCellSize {
	columns: number;
	rows: number;
}

export interface KittyImageMetadata extends ImageCellSize {
	imageId: number;
	widthPx: number;
	heightPx: number;
	/** Names the transmitted data (`payloadFingerprint`). The same data under the same id is the same transmission. */
	content?: string;
}

interface RegisteredKittyImageMetadata extends KittyImageMetadata {
	transmissionGeneration: number;
}

export interface KittyImagePlacement {
	imageId: number;
	transmissionGeneration: number;
	transmissionBytes: number;
	estimatedDecodedBytes: number;
	sequence: string;
	replacementLine: string;
	/** Where the transmission sits in the line. */
	transfer: readonly [start: number, end: number];
}

const kittyImageMetadata = new Map<number, RegisteredKittyImageMetadata>();
let kittyTransmissionGeneration = 0;

const FINGERPRINT_SAMPLE = 64;

/**
 * Tells one payload from another without reading all of it: its length and a hash of five samples. Not the samples
 * themselves, because a slice of a string keeps the whole string in memory.
 */
export function payloadFingerprint(data: string): string {
	let hash = 0x811c9dc5;
	for (const at of [0, 0.25, 0.5, 0.75, 1]) {
		const start = Math.floor(Math.max(0, data.length - FINGERPRINT_SAMPLE) * at);
		const end = Math.min(data.length, start + FINGERPRINT_SAMPLE);
		for (let index = start; index < end; index++) hash = Math.imul(hash ^ data.charCodeAt(index), 0x01000193);
	}
	return `${data.length}:${(hash >>> 0).toString(36)}`;
}

export function registerKittyImageMetadata(metadata: KittyImageMetadata): void {
	const known = kittyImageMetadata.get(metadata.imageId);
	// A component that renders the same image again (a card released and painted again) has not sent anything new: a
	// terminal that holds the image is asked to place it, not sent megabytes it already has.
	const same =
		known !== undefined &&
		metadata.content !== undefined &&
		known.content === metadata.content &&
		known.widthPx === metadata.widthPx &&
		known.heightPx === metadata.heightPx;
	if (!same) kittyTransmissionGeneration += 1;
	const transmissionGeneration = same ? known.transmissionGeneration : kittyTransmissionGeneration;
	kittyImageMetadata.delete(metadata.imageId);
	kittyImageMetadata.set(metadata.imageId, { ...metadata, transmissionGeneration });
	if (kittyImageMetadata.size > 1000) {
		const oldestImageId = kittyImageMetadata.keys().next().value;
		if (oldestImageId !== undefined) kittyImageMetadata.delete(oldestImageId);
	}
}

function getRegisteredKittyImageMetadata(line: string): RegisteredKittyImageMetadata | undefined {
	const controls = /\x1b_G([^;]*);/.exec(line)?.[1];
	if (!controls) return undefined;
	const imageId = /(?:^|,)i=(\d+)(?:,|$)/.exec(controls)?.[1];
	return imageId === undefined ? undefined : kittyImageMetadata.get(Number.parseInt(imageId, 10));
}

export function getKittyImageMetadata(line: string): KittyImageMetadata | undefined {
	const metadata = getRegisteredKittyImageMetadata(line);
	if (!metadata) return undefined;
	return {
		imageId: metadata.imageId,
		columns: metadata.columns,
		rows: metadata.rows,
		widthPx: metadata.widthPx,
		heightPx: metadata.heightPx,
	};
}

const KITTY_PLACEMENT_CONTROL_KEYS = new Set([
	"i",
	"p",
	"x",
	"y",
	"w",
	"h",
	"X",
	"Y",
	"c",
	"r",
	"C",
	"U",
	"z",
	"P",
	"Q",
	"H",
	"V",
]);

/** A transfer can span several APCs, each in its own tmux passthrough envelope. */
export function getKittyTransmission(line: string) {
	const match = /(\x1bPtmux;\x1b)?\x1b_G([^;\x1b]*);/.exec(line);
	if (!match) return undefined;
	const wrapped = Boolean(match[1]);
	const prefix = (match[1] ?? "") + KITTY_PREFIX;
	const terminator = wrapped ? "\x1b\x1b\\\x1b\\" : "\x1b\\";
	let controls = match[2];
	let offset = match.index + match[0].length;
	while (true) {
		const stop = line.indexOf(terminator, offset);
		if (stop === -1) return undefined;
		const end = stop + terminator.length;
		if (!/(?:^|,)m=1(?:,|$)/.test(controls)) return { start: match.index, end, controls: match[2], wrapped };
		if (!line.startsWith(prefix, end)) return undefined;
		const controlsEnd = line.indexOf(";", end + prefix.length);
		if (controlsEnd === -1) return undefined;
		controls = line.slice(end + prefix.length, controlsEnd);
		offset = controlsEnd + 1;
	}
}

/** Build a placement-only command for an image line emitted by {@link renderImage}. */
export function getKittyImagePlacement(line: string): KittyImagePlacement | undefined {
	const metadata = getRegisteredKittyImageMetadata(line);
	if (!metadata) return undefined;
	const transfer = getKittyTransmission(line);
	if (!transfer) return undefined;
	const controls = transfer.controls
		.split(",")
		.filter((control) => KITTY_PLACEMENT_CONTROL_KEYS.has(control.split("=", 1)[0] ?? ""));
	const command = `\x1b_Ga=p,q=2,${controls.join(",")}\x1b\\`;
	const sequence = transfer.wrapped ? wrapTmuxPassthrough(command) : command;
	return {
		imageId: metadata.imageId,
		transmissionGeneration: metadata.transmissionGeneration,
		transmissionBytes: transfer.end - transfer.start,
		estimatedDecodedBytes: metadata.widthPx * metadata.heightPx * 4,
		sequence,
		replacementLine: `${line.slice(0, transfer.start)}${sequence}${line.slice(transfer.end)}`,
		transfer: [transfer.start, transfer.end],
	};
}

export function cropKittyImageLine(line: string, hiddenRows: number, visibleRows: number): string {
	const metadata = getKittyImageMetadata(line);
	const match = /\x1b_G([^;]*);/.exec(line);
	if (!metadata || !match || hiddenRows < 0 || hiddenRows >= metadata.rows || visibleRows <= 0) return line;
	const croppedRows = Math.min(visibleRows, metadata.rows - hiddenRows);
	if (hiddenRows === 0 && croppedRows === metadata.rows) return line;
	const sourceY = Math.floor((metadata.heightPx * hiddenRows) / metadata.rows);
	const sourceEnd = Math.ceil((metadata.heightPx * (hiddenRows + croppedRows)) / metadata.rows);
	const sourceHeight = Math.max(1, Math.min(metadata.heightPx, sourceEnd) - sourceY);
	const controls = match[1].split(",").filter((control) => !/^[yhr]=/.test(control));
	controls.push(`y=${sourceY}`, `h=${sourceHeight}`, `r=${croppedRows}`);
	return `${line.slice(0, match.index)}\x1b_G${controls.join(",")};${line.slice(match.index + match[0].length)}`;
}

function chooseLessDistortedCellCount(upperCount: number, idealCount: number): number {
	if (upperCount <= 1) return upperCount;

	const lowerCount = upperCount - 1;
	const upperDistortion = Math.max(upperCount / idealCount, idealCount / upperCount);
	const lowerDistortion = Math.max(lowerCount / idealCount, idealCount / lowerCount);
	return lowerDistortion < upperDistortion ? lowerCount : upperCount;
}

export function calculateImageCellSize(
	imageDimensions: ImageDimensions,
	maxWidthCells: number,
	maxHeightCells?: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
	optimizeAspectRatio = false,
): ImageCellSize {
	const maxWidth = Math.max(1, Math.floor(maxWidthCells));
	const maxHeight = maxHeightCells === undefined ? undefined : Math.max(1, Math.floor(maxHeightCells));
	const imageWidth = Math.max(1, imageDimensions.widthPx);
	const imageHeight = Math.max(1, imageDimensions.heightPx);

	const widthScale = (maxWidth * cellDimensions.widthPx) / imageWidth;
	const heightScale = maxHeight === undefined ? widthScale : (maxHeight * cellDimensions.heightPx) / imageHeight;
	const scale = Math.min(widthScale, heightScale);

	const scaledWidthPx = imageWidth * scale;
	const scaledHeightPx = imageHeight * scale;
	let columns = Math.max(1, Math.min(maxWidth, Math.ceil(scaledWidthPx / cellDimensions.widthPx)));
	const heightRows = scaledHeightPx / cellDimensions.heightPx;
	let rows = Math.max(1, Math.ceil(heightRows));
	if (maxHeight !== undefined) {
		rows = Math.min(maxHeight, rows);
	}

	if (!optimizeAspectRatio) {
		return { columns, rows };
	}

	if (widthScale <= heightScale) {
		const idealRows = (columns * cellDimensions.widthPx * imageHeight) / (imageWidth * cellDimensions.heightPx);
		rows = chooseLessDistortedCellCount(rows, idealRows);
	} else {
		const idealColumns = (rows * cellDimensions.heightPx * imageWidth) / (imageHeight * cellDimensions.widthPx);
		columns = chooseLessDistortedCellCount(columns, idealColumns);
	}

	return { columns, rows };
}

/** Enough base64 for the PNG signature and the IHDR size; decoding a whole picture for them cost its size again. */
const PNG_HEADER_CHARS = 64;

export function getPngDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data.slice(0, PNG_HEADER_CHARS), "base64");

		if (buffer.length < 24) {
			return null;
		}

		if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
			return null;
		}

		const width = buffer.readUInt32BE(16);
		const height = buffer.readUInt32BE(20);

		return { widthPx: width, heightPx: height };
	} catch {
		return null;
	}
}

export function getJpegDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 2) {
			return null;
		}

		if (buffer[0] !== 0xff || buffer[1] !== 0xd8) {
			return null;
		}

		let offset = 2;
		while (offset < buffer.length - 9) {
			if (buffer[offset] !== 0xff) {
				offset++;
				continue;
			}

			const marker = buffer[offset + 1];

			if (marker >= 0xc0 && marker <= 0xc2) {
				const height = buffer.readUInt16BE(offset + 5);
				const width = buffer.readUInt16BE(offset + 7);
				return { widthPx: width, heightPx: height };
			}

			if (offset + 3 >= buffer.length) {
				return null;
			}
			const length = buffer.readUInt16BE(offset + 2);
			if (length < 2) {
				return null;
			}
			offset += 2 + length;
		}

		return null;
	} catch {
		return null;
	}
}

export function getGifDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 10) {
			return null;
		}

		const sig = buffer.subarray(0, 6).toString("ascii");
		if (sig !== "GIF87a" && sig !== "GIF89a") {
			return null;
		}

		const width = buffer.readUInt16LE(6);
		const height = buffer.readUInt16LE(8);

		return { widthPx: width, heightPx: height };
	} catch {
		return null;
	}
}

export function getWebpDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 30) {
			return null;
		}

		const riff = buffer.subarray(0, 4).toString("ascii");
		const webp = buffer.subarray(8, 12).toString("ascii");
		if (riff !== "RIFF" || webp !== "WEBP") {
			return null;
		}

		const chunk = buffer.subarray(12, 16).toString("ascii");
		if (chunk === "VP8 ") {
			if (buffer.length < 30) return null;
			const width = buffer.readUInt16LE(26) & 0x3fff;
			const height = buffer.readUInt16LE(28) & 0x3fff;
			return { widthPx: width, heightPx: height };
		} else if (chunk === "VP8L") {
			if (buffer.length < 25) return null;
			const bits = buffer.readUInt32LE(21);
			const width = (bits & 0x3fff) + 1;
			const height = ((bits >> 14) & 0x3fff) + 1;
			return { widthPx: width, heightPx: height };
		} else if (chunk === "VP8X") {
			if (buffer.length < 30) return null;
			const width = (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)) + 1;
			const height = (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)) + 1;
			return { widthPx: width, heightPx: height };
		}

		return null;
	} catch {
		return null;
	}
}

export function getImageDimensions(base64Data: string, mimeType: string): ImageDimensions | null {
	if (mimeType === "image/png") {
		return getPngDimensions(base64Data);
	}
	if (mimeType === "image/jpeg") {
		return getJpegDimensions(base64Data);
	}
	if (mimeType === "image/gif") {
		return getGifDimensions(base64Data);
	}
	if (mimeType === "image/webp") {
		return getWebpDimensions(base64Data);
	}
	return null;
}

/** The cells `renderImage` gives an image of these dimensions on a terminal with `caps`. */
export function renderedImageCellSize(
	imageDimensions: ImageDimensions,
	options: ImageRenderOptions = {},
	caps: TerminalCapabilities = getCapabilities(),
): ImageCellSize {
	// Reduce Kitty's cell-aligned distortion without shrinking iTerm2 reservations.
	const size = calculateImageCellSize(
		imageDimensions,
		options.maxWidthCells ?? 80,
		options.maxHeightCells,
		getCellDimensions(),
		caps.images === "kitty",
	);
	if (caps.images !== "kitty" || !caps.kittyUnicodePlaceholders) return size;
	return { columns: Math.min(size.columns, KITTY_PLACEHOLDER_MAX), rows: Math.min(size.rows, KITTY_PLACEHOLDER_MAX) };
}

export function renderImage(
	base64Data: string,
	imageDimensions: ImageDimensions,
	options: ImageRenderOptions = {},
): { sequence: string; columns: number; rows: number; imageId?: number; lines?: string[] } | null {
	const caps = getCapabilities();

	if (!caps.images) {
		return null;
	}

	const size = renderedImageCellSize(options.layoutDimensions ?? imageDimensions, options, caps);

	if (caps.images === "kitty" && caps.kittyUnicodePlaceholders) {
		// Virtual placement: transmit once, then show the image with plain-text
		// placeholder cells. Under tmux the placeholder cells move/clip with the
		// pane, so split layouts render correctly.
		const imageId = options.imageId ?? allocateImageId();
		const { columns, rows } = size;
		const sequence = encodeKitty(base64Data, { columns, rows, imageId, virtual: true });
		const lines = buildKittyPlaceholderRows(imageId, size);
		lines[0] = sequence + (lines[0] ?? "");
		return { sequence, columns, rows, imageId, lines };
	}

	if (caps.images === "kitty") {
		if (options.imageId !== undefined) {
			registerKittyImageMetadata({
				imageId: options.imageId,
				columns: size.columns,
				rows: size.rows,
				widthPx: imageDimensions.widthPx,
				heightPx: imageDimensions.heightPx,
				content: payloadFingerprint(base64Data),
			});
		}
		const sequence = encodeKitty(base64Data, {
			columns: size.columns,
			rows: size.rows,
			imageId: options.imageId,
			moveCursor: options.moveCursor,
		});
		return { sequence, columns: size.columns, rows: size.rows, imageId: options.imageId };
	}

	if (caps.images === "iterm2") {
		const sequence = encodeITerm2(base64Data, {
			width: size.columns,
			height: "auto",
			preserveAspectRatio: options.preserveAspectRatio ?? true,
		});
		return { sequence, columns: size.columns, rows: size.rows };
	}

	return null;
}

/**
 * Wrap text in an OSC 8 hyperlink sequence.
 * The text is rendered as a clickable hyperlink in terminals that support OSC 8
 * (Ghostty, Kitty, WezTerm, iTerm2, VSCode, and others).
 * In terminals that do not support OSC 8, the escape sequences are ignored
 * and only the plain text is displayed.
 *
 * @param text - The visible text to display
 * @param url - Oversized targets stay unlinked because wrapping repeats the URL on every row.
 */
export function hyperlink(text: string, url: string): string {
	return url.length > 8192 ? text : `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
}

/** Shown in an image's first row while its data is not on the terminal yet; the image's other rows stay blank. */
export const IMAGE_LOADING_LABEL = "[Image Loading...]";

export function imageFallback(mimeType: string, dimensions?: ImageDimensions, filename?: string): string {
	const parts: string[] = [];
	if (filename) {
		const sanitized = sanitizeTerminalLabel(filename);
		const display = shortenImagePath(sanitized);
		parts.push(
			getCapabilities().hyperlinks && isAbsolute(sanitized)
				? hyperlink(display, pathToFileURL(sanitized).href)
				: display,
		);
	}
	parts.push(`[${sanitizeTerminalLabel(mimeType)}]`);
	if (dimensions) parts.push(`${dimensions.widthPx}x${dimensions.heightPx}`);
	const hint = getCapabilities().imageHint;
	return hint ? `[Image: ${parts.join(" ")}] (${hint})` : `[Image: ${parts.join(" ")}]`;
}
