import { lstat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { withResolutionDeadline } from "../../../tools/bounded-realpath.ts";
import type { PathPlatform } from "./path-match.ts";
import { offThisMachine } from "./resolve.ts";

/**
 * `path` with macOS's own links written out: `/tmp`, `/var` and `/etc` always lead to `/private/...`, so a slow machine
 * needs no lookup to know where they go.
 */
export const withoutSystemLinks = (path: string, platform: PathPlatform): string =>
	platform === "darwin" ? path.replace(/^\/(?:tmp|var|etc)(?=\/|$)/i, "/private$&") : path;

/**
 * The paths a symlink may lead somewhere else, among paths that were not resolved: the lookup did not finish
 * (senpi#9430) or the call names more paths than are resolved one by one (senpi#9433). Such a path counts when one of the
 * folders on the way is a link, or did not answer within `deadlineMs`. Without a link the spelling is the location, so
 * the text checks already decided it. A folder that is missing or may not be searched holds nothing the call could reach.
 * A path on a network root or an unmounted automount is left out, as every other probe leaves it (senpi#7157).
 */
export async function maybeLinked(
	paths: readonly string[],
	platform: PathPlatform,
	deadlineMs: number,
): Promise<ReadonlySet<string>> {
	const links = new Map<string, Promise<boolean>>();
	const isLink = (path: string): Promise<boolean> => {
		const known = links.get(path);
		if (known) return known;
		const answer = lstat(path).then(
			(stats) => stats.isSymbolicLink(),
			() => false,
		);
		links.set(path, answer);
		return answer;
	};
	const clear = new Set<string>();
	const checking = Promise.all(
		paths.map(async (path) => {
			const parts: string[] = [];
			for (let part = withoutSystemLinks(resolve(path), platform); part !== dirname(part); part = dirname(part))
				parts.push(part);
			const linked =
				!offThisMachine({ op: "exists", path }, platform) && (await Promise.all(parts.map(isLink))).includes(true);
			if (!linked) clear.add(path);
		}),
	);
	// Past the deadline whatever has no answer yet stays in the result: unknown counts as linked.
	await withResolutionDeadline(checking, deadlineMs);
	return new Set(paths.filter((path) => !clear.has(path)));
}
