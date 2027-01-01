/** The 18 ranked user paths of the plan, in the plan's order; every driver names the one it measures. */
export const RANKED_PATHS = [
	"Launch",
	"Key press to glyph",
	"Enter to request sent",
	"Streaming to screen",
	"Tool call",
	"Turn end",
	"Long transcript scroll and resize",
	"Child task",
	"Eval cell",
	"Session resume and open",
	"Compaction",
	"Idle session",
	"MCP",
	"RPC host",
	"Quit",
	"Config reload",
	"CLI help and version",
	"OpenCode and Codex plugin init and hooks",
] as const;

export type RankedPathName = (typeof RANKED_PATHS)[number];

export function isRankedPathName(value: unknown): value is RankedPathName {
	return RANKED_PATHS.some((name) => name === value);
}

/** The plan's rank of a ranked path: 1 for Launch through 18. */
export function rankedRank(name: RankedPathName): number {
	return RANKED_PATHS.findIndex((ranked) => ranked === name) + 1;
}

/** The ranked paths of the plan that no driver names. */
export function missingRankedPaths(paths: readonly { readonly ranked: RankedPathName }[]): readonly RankedPathName[] {
	return RANKED_PATHS.filter((name) => !paths.some((path) => path.ranked === name));
}

/** One line for every driver whose rank is not the plan's rank of the path it names. */
export function mismatchedRanks(
	paths: readonly { readonly id: string; readonly ranked: RankedPathName; readonly rank: number }[],
): readonly string[] {
	return paths
		.filter((path) => path.rank !== rankedRank(path.ranked))
		.map((path) => `${path.id}: rank ${path.rank}, but "${path.ranked}" is ${rankedRank(path.ranked)}`);
}
