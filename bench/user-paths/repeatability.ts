// The repeatability rule of the baseline, fixed before measuring: two identical runs (the two sides A and B of
// one build) may differ in the median wall time by at most 5% of the smaller median, or 2 ms, whichever is larger.

export const LIMIT_SHARE = 0.05;
export const LIMIT_FLOOR_MS = 2;

/** The side of counted run `run` (1 based) under a repeating side order such as "ABBA"; seed runs have none. */
export function sideOfRun(sides: string | undefined, run: number): string | undefined {
	if (sides === undefined || run < 1) return undefined;
	return sides[(run - 1) % sides.length];
}

export interface LimitCheck {
	readonly a: number;
	readonly b: number;
	readonly differenceMs: number;
	readonly allowedMs: number;
	/** Difference as a share of the smaller median; infinite when that median is 0 and the other is not. */
	readonly share: number;
	readonly inside: boolean;
}

export function checkLimit(a: number, b: number): LimitCheck {
	const differenceMs = Math.abs(a - b);
	const smaller = Math.min(a, b);
	const allowedMs = Math.max(smaller * LIMIT_SHARE, LIMIT_FLOOR_MS);
	const share = smaller === 0 ? (differenceMs === 0 ? 0 : Number.POSITIVE_INFINITY) : differenceMs / smaller;
	return { a, b, differenceMs, allowedMs, share, inside: differenceMs <= allowedMs };
}
