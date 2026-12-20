import { getKittyImageMetadata, getKittyTransmission, isImageLine } from "./terminal-image.ts";
import type { OverlayBounds } from "./tui.ts";
import { extractAnsiCode, visibleWidth } from "./utils.ts";

function placement(line: string, row: number) {
	const kitty = getKittyTransmission(line);
	if (kitty) {
		// Virtual placements are ordinary placeholder cells, clipped by the text compositor.
		if (/(?:^|,)U=1(?:,|$)/.test(kitty.controls)) return undefined;
		const metadata = getKittyImageMetadata(line);
		const width = Number(/(?:^|,)c=(\d+)/.exec(kitty.controls)?.[1]) || metadata?.columns || Infinity;
		const height = Number(/(?:^|,)r=(\d+)/.exec(kitty.controls)?.[1]) || metadata?.rows || 1;
		return { start: kitty.start, end: kitty.end, row, width, height };
	}

	// iTerm2 reserves blank rows above the OSC, then moves up to the first one to paint.
	const match = /(\x1b\[(\d+)A)?(?:\x1bPtmux;\x1b)?\x1b\]1337;File=([^:]*):/.exec(line);
	if (!match) return undefined;
	const up = Number(match[2]) || 0;
	const offset = match.index + (match[1]?.length ?? 0);
	const command = extractAnsiCode(line, offset);
	if (!command) return undefined;
	// Percent, pixel and automatic widths have no reliable right edge in cells.
	const width = Number(/(?:^|;)width=(\d+)(?:;|$)/.exec(match[3])?.[1]) || Infinity;
	return { start: match.index, end: offset + command.length, row: row - up, width, height: up + 1 };
}

/** Resolve images in the layer just painted against all panels above it. */
export function prepareOverlayImages(
	lines: string[],
	viewportStart: number,
	panels: readonly OverlayBounds[],
	layer: number,
	adjacent: Map<number, string>,
): void {
	// The base layer starts at the viewport; later layers only introduce images on their own rows.
	const previous = panels[layer - 1];
	const start = viewportStart + (previous?.row ?? 0);
	const end = previous ? Math.min(lines.length, start + previous.height) : lines.length;
	for (let i = start; i < end; i++) {
		const line = lines[i];
		if (!isImageLine(line)) continue;
		const anchor = i - viewportStart;
		const image = placement(line, anchor);
		if (!image) continue;
		const col = visibleWidth(line.slice(0, image.start));
		let beside = false;
		let covered = false;
		for (let j = layer; j < panels.length; j++) {
			const panel = panels[j];
			if (panel.height === 0 || panel.width === 0) continue;
			if (image.row >= panel.row + panel.height || image.row + image.height <= panel.row) continue;
			if (col < panel.col + panel.width && col + image.width > panel.col) {
				covered = true;
				break;
			}
			if (anchor >= panel.row && anchor < panel.row + panel.height) beside = true;
		}
		if (!covered && !beside) continue;
		lines[i] = line.slice(0, image.start) + line.slice(image.end);
		// Paint disjoint anchors after the text so padding cannot erase the image or inherit its cursor motion.
		if (!covered) adjacent.set(i, `\x1b[${col + 1}G${line.slice(image.start, image.end)}`);
	}
}
