import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { formatDisplayVersion } from "../version-label.ts";

const LOGO = [
	" ██████╗ ███╗   ███╗ ██████╗ ",
	"██╔═══██╗████╗ ████║██╔═══██╗",
	"██║   ██║██╔████╔██║██║   ██║",
	"╚██████╔╝██║ ╚═╝ ██║╚██████╔╝",
	" ╚═════╝ ╚═╝     ╚═╝ ╚═════╝ ",
];

/** Widest the panel is allowed to grow: past this a card reads as a wall, not a panel. */
const STARTUP_CARD_MAX_COLUMNS = 120;
/** Narrowest usable panel: below this the mark and the divider stop fitting. */
const STARTUP_CARD_MIN_COLUMNS = 52;

export interface StartupCardInput {
	appName: string;
	version: string;
	cwd: string;
	actions: string;
	hints: string;
	detail?: string;
	examples?: readonly string[];
	/** Collapsed self-check summary shown where "Recent activity" used to be. */
	selfCheck?: readonly string[];
	/**
	 * The columns the host is painting into, not the terminal width: a side panel narrows the
	 * transcript, and the card must fit that column or it hangs under the panel.
	 */
	columns?: number;
	/** Model shown under the mark, the way the reference panel names it. */
	model?: string;
}

/** Width without ANSI escapes: the panel pads by columns, not by bytes. */
function visibleLength(text: string): number {
	return text.replace(/\u001b\[[0-9;]*m/g, "").length;
}

/**
 * Welcome panel in the shape the reference CLI uses: the product name embedded in the top border,
 * a left column with the mark, a divider, and a right column with tips and recent activity. Every
 * cell is cut and padded from its own visible width, so the frame cannot drift out of line.
 */
export function startupCardLines(input: StartupCardInput): string[] {
	const columns = input.columns ?? process.stdout.columns ?? 80;
	const total = Math.min(STARTUP_CARD_MAX_COLUMNS, Math.max(STARTUP_CARD_MIN_COLUMNS, Math.floor(columns)));
	// The mark is 30 columns wide: the left column keeps room for it, and the right column takes
	// whatever is left (at least a readable minimum).
	const leftWidth = Math.min(34, Math.max(31, Math.floor((total - 3) * 0.5)));
	const rightWidth = Math.max(12, total - 3 - leftWidth);
	const edge = (text: string) => theme.fg("accent", text);

	const cell = (content: string, width: number): string => {
		if (width <= 0) return "";
		// No ellipsis: it would be appended after the styled run and take the terminal's default
		// foreground (green here) instead of the cell's own colour.
		const clipped = truncateToWidth(content, width, "");
		return `${clipped}${" ".repeat(Math.max(0, width - visibleWidth(clipped)))}`;
	};
	const centre = (content: string, width: number): string => {
		const pad = Math.max(0, Math.floor((width - visibleLength(content)) / 2));
		return `${" ".repeat(pad)}${content}`;
	};

	const title = ` ${theme.fg("accent", input.appName)} ${theme.fg("dim", formatDisplayVersion(input.version))} `;
	// Measured from the painted title, not the raw version: a build label can render longer than
	// the version string, and a one-column miss is what leaves the top-right corner unjoined.
	const titleWidth = visibleLength(title);
	const lines: string[] = [`${edge("╭─")}${title}${edge(`${"─".repeat(Math.max(0, total - titleWidth - 3))}╮`)}`];

	const tips =
		input.examples !== undefined && input.examples.length > 0
			? input.examples
			: ["Run /help for the command list", "Type / for the command palette"];

	const leftRows: string[] = [
		"",
		centre(theme.bold(theme.fg("text", `Welcome back!`)), leftWidth),
		"",
		...LOGO.map((row) => centre(theme.fg("accent", theme.bold(row)), leftWidth)),
		"",
		"",
		`  ${theme.fg("muted", input.model ?? "")}`,
		`  ${theme.fg("muted", input.cwd)}`,
	];
	// No ellipsis: a notice wraps to as many rows as it needs. Past the row budget the rest is
	// left out whole (a "+N more" count), never cut mid-sentence.
	const selfCheckRows = (rows: readonly string[] | undefined, width: number): string[] => {
		const source = rows !== undefined && rows.length > 0 ? rows : ["No startup notices"];
		const wrapped: string[] = [];
		let shown = 0;
		for (const row of source) {
			const lines = wrapTextWithAnsi(row, Math.max(4, width - 2));
			if (wrapped.length + lines.length > 8) break;
			wrapped.push(...lines.map((line) => ` ${theme.fg("muted", line)}`));
			shown += 1;
		}
		const hidden = source.length - shown;
		if (hidden > 0) wrapped.push(` ${theme.fg("dim", `+${hidden} more`)}`);
		return wrapped;
	};
	const rightRows: string[] = [
		"",
		` ${theme.fg("accent", theme.bold("Tips for getting started"))}`,
		` ${theme.fg("muted", tips[0] ?? "")}`,
		` ${theme.fg("muted", tips[1] ?? "")}`,
		` ${edge("─".repeat(Math.max(0, rightWidth - 2)))}`,
		` ${theme.fg("accent", theme.bold("Self-check"))}`,
		...selfCheckRows(input.selfCheck, rightWidth),
	];

	const height = Math.max(leftRows.length, rightRows.length);
	for (let row = 0; row < height; row += 1) {
		const left = cell(leftRows[row] ?? "", leftWidth);
		const right = cell(rightRows[row] ?? "", rightWidth);
		lines.push(`${edge("│")}${left}${edge("│")}${right}${edge("│")}`);
	}
	lines.push(`${edge("╰")}${edge("─".repeat(total - 2))}${edge("╯")}`);
	return lines;
}
