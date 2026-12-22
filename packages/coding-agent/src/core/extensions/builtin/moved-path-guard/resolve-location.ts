import { lstat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { RESOLUTION_TIMED_OUT, withResolutionDeadline } from "../../../tools/bounded-realpath.ts";
import { canonicalizeFilesystemPath } from "../../../tools/filesystem-policy.ts";
import type { PathPlatform } from "./path-match.ts";
import { offThisMachine } from "./resolve.ts";
import { leavesUnknown } from "./unknown-answer.ts";

/** macOS's own links `/tmp`, `/var` and `/etc` always lead to `/private/...`, so the resolver writes them out. */
export const withoutSystemLinks = (path: string, platform: PathPlatform): string =>
	platform === "darwin" ? path.replace(/^\/(?:tmp|var|etc)(?=\/|$)/i, "/private$&") : path;

/** Whether no folder on the way is a link, so the spelling already is the location. */
async function isPlainSpelling(path: string, platform: PathPlatform): Promise<boolean> {
	// A Windows short name (`QKIM~1`) names a folder by another spelling without being a link.
	if (platform === "win32" && /~\d/.test(path)) return false;
	const parts: string[] = [];
	for (let part = path; part !== dirname(part); part = dirname(part)) parts.push(part);
	const links = await Promise.all(
		parts.map((part) =>
			lstat(part).then(
				(stats) => stats.isSymbolicLink(),
				(error: unknown) => leavesUnknown(error),
			),
		),
	);
	return !links.includes(true);
}

/**
 * Where `path` leads, or `undefined` when that stays unknown. When `realpath` does not answer within `deadlineMs`, the
 * folders on the way are examined one by one: without a link among them the spelling is the location. A path the
 * process may not resolve (EACCES, ENAMETOOLONG) is judged by its spelling, since the call cannot reach it either.
 */
export async function resolveLocation(
	path: string,
	platform: PathPlatform,
	deadlineMs: number,
	onTimeout: () => void,
): Promise<string | undefined> {
	const spelled = withoutSystemLinks(resolve(path), platform);
	try {
		const real = await withResolutionDeadline(canonicalizeFilesystemPath(spelled), deadlineMs);
		if (real !== RESOLUTION_TIMED_OUT) return real;
	} catch (error) {
		if (!leavesUnknown(error)) return spelled;
	}
	onTimeout();
	// Examining a path under an unmounted automount would hold a filesystem thread for good (senpi#7157).
	if (offThisMachine({ op: "exists", path: spelled }, platform)) return undefined;
	const plain = await withResolutionDeadline(isPlainSpelling(spelled, platform), deadlineMs);
	return plain === true ? spelled : undefined;
}
