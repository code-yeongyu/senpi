const GAUGE_CELLS = 10;
const PARTIAL_BLOCKS = "\u258f\u258e\u258d\u258c\u258b\u258a\u2589";
const GAUGE = /^[\u2588-\u258f]*\u2591*$/;

/** A plain-text gauge that fills in eighth-cell steps; `ratio` is clamped to 0..1. */
export function gaugeGlyphs(ratio: number): string {
	const total = GAUGE_CELLS * 8;
	const eighths = Number.isFinite(ratio) ? Math.min(total, Math.max(0, Math.round(ratio * total))) : 0;
	const filled = "\u2588".repeat(Math.floor(eighths / 8)) + PARTIAL_BLOCKS.charAt((eighths % 8) - 1);
	return filled + "\u2591".repeat(GAUGE_CELLS - filled.length);
}

/** The ratio `gaugeGlyphs` drew, or undefined when `glyphs` is not a gauge. */
export function gaugeRatio(glyphs: string): number | undefined {
	if (glyphs === "" || !GAUGE.test(glyphs)) return undefined;
	let eighths = 0;
	for (const glyph of glyphs) if (glyph !== "\u2591") eighths += 0x2590 - glyph.charCodeAt(0);
	return eighths / (glyphs.length * 8);
}
