/** Full-width rows of the screen that scroll together. */
export interface ScrollRows {
	readonly top: number;
	readonly height: number;
}

export interface RegionScroll {
	/** Moves the rows inside the terminal; the rows it uncovers are blank. */
	readonly sequence: string;
	/** What the terminal shows after `sequence`, one entry per screen row; an uncovered row is "". */
	readonly screen: readonly string[];
}

/**
 * Lets the terminal move rows it already shows instead of writing them again: `lines` rows up, or down when negative.
 * Undefined when that would not leave more rows of `next` in place than are there already, as when the content changed
 * along with its position. The caller writes every row of `next` that still differs from the returned screen.
 */
export function scrollRegion(
	previous: readonly string[],
	next: readonly string[],
	rows: ScrollRows,
	lines: number,
): RegionScroll | undefined {
	const distance = Math.abs(lines);
	if (distance === 0 || distance >= rows.height) return undefined;
	const screen = [...previous];
	let gained = 0;
	for (let offset = 0; offset < rows.height; offset++) {
		const row = rows.top + offset;
		const from = offset + lines;
		const moved = from >= 0 && from < rows.height ? (previous[rows.top + from] ?? "") : "";
		screen[row] = moved;
		if (moved === next[row]) gained++;
		if (previous[row] === next[row]) gained--;
	}
	if (gained <= 0) return undefined;
	// Deleting or inserting lines at the region's top scrolls it on every terminal; the Linux console has no SU or SD.
	// The reset keeps uncovered rows blank on terminals that fill them with the current background color.
	const region = `\x1b[${rows.top + 1};${rows.top + rows.height}r\x1b[${rows.top + 1};1H`;
	const sequence = `\x1b[0m${region}\x1b[${distance}${lines > 0 ? "M" : "L"}\x1b[r`;
	return { sequence, screen };
}
