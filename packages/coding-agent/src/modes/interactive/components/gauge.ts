import { mixColors } from "@earendil-works/pi-tui";
import { type ThemeColor, theme } from "../theme/theme.ts";

/** How much of the gauge color tints the filled part; it stays faint so that the text on it comes first. */
const FILL_TINT = 0.2;

/** Draws a gauge behind single-width text: the background of the first `ratio` of the columns takes the tint. */
export function paintGauge(
	parts: readonly { readonly text: string; readonly bold?: boolean }[],
	ratio: number,
	color: ThemeColor,
): string {
	const track = theme.colors.selectedBg;
	const fill = mixColors(track, theme.colors[color], FILL_TINT, "srgb");
	const columns = parts.reduce((sum, part) => sum + part.text.length, 0);
	let left = Math.round(Math.min(1, Math.max(0, ratio)) * columns);
	let line = "";
	for (const { text, bold } of parts) {
		const filled = text.slice(0, left);
		const free = text.slice(filled.length);
		if (filled) line += theme.style(filled, { fg: "text", bg: fill, bold });
		if (free) line += theme.style(free, { fg: "text", bg: track, bold });
		left -= filled.length;
	}
	return line;
}
