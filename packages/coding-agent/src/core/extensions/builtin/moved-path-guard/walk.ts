import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { parseMovedBreadcrumb } from "./breadcrumb.ts";
import {
	breadcrumbFile,
	type FolderReply,
	folderProblem,
	gitEntryOf,
	homeMarkerFile,
	isBoundToHome,
	isInHome,
	MAX_HOPS,
	type MovedPath,
	movedMatch,
	movedToInHome,
	parsedBreadcrumb,
	trustedBreadcrumb,
	type TrustedJson,
	trustedFolder,
} from "./breadcrumb-trust.ts";
import {
	isLegacyRoot,
	LEGACY_ROOT_NAMES,
	prefixKey,
	rememberedReused,
	rememberReused,
	rememberTrustedBreadcrumb,
} from "./known-moves.ts";
import { type PathPlatform, sameSegment } from "./path-match.ts";

/** One filesystem question the walk asks; the sync and async resolvers answer it with their own I/O. */
export type ResolverStep =
	| { readonly op: "canonical"; readonly path: string }
	| { readonly op: "json"; readonly file: string }
	| { readonly op: "exists"; readonly path: string }
	| { readonly op: "folder"; readonly path: string; readonly follow: boolean }
	| { readonly op: "home" };

/**
 * The synchronous resolver's answer to a step whose I/O failed: it only looks for where a session's files live now, so
 * "unknown" may mean "not moved" there. The guard's check does not use it for a failure; there the step throws and the
 * call is refused (senpi#9424). Both use it for a path that is not on this machine.
 */
export function failedReply(_step: ResolverStep): unknown {
	return undefined;
}

/** The user's home as `os.homedir()` spells it, plus its realpath when a resolver could answer the `home` step. */
function* homeSpellings(): Walk<string[]> {
	const home = homedir();
	const real = (yield { op: "home" }) as string | undefined;
	return real !== undefined && real !== home ? [home, real] : [home];
}

type Walk<T> = Generator<ResolverStep, T, unknown>;

/**
 * The first folder on the way to a canonical path that is known not to exist, if any. No breadcrumb lies in or below it,
 * so the walk starts above it: a long text can have thousands of names there, each as long as the text before it.
 */
export type FirstMissing = (canonical: string) => string | undefined;

/**
 * The old root `dir` as the walk's caller spelled it, for the text fallback (sixth review MEDIUM-1): `path` without the
 * segments `canonical` has below `dir`, when `path` ends in the same segment names, and only when that is a legacy
 * data root under one of the user's home spellings (`~/.t3`, `~/.omo-app`), the one place a symlink (`~/.t3` itself
 * or `$HOME`) makes commands name the root differently from the walk. Matching names alone are not proof: a
 * same-named symlink elsewhere (`~/code/worktrees -> ~/.t3/worktrees`, or `C:\worktrees` on Windows) would make its
 * parent an old-root spelling and refuse live paths there on a step timeout (seventh review LOW-A). The check is by
 * text, so it adds no filesystem work. `undefined` otherwise.
 */
function calledSpelling(
	path: string,
	canonical: string,
	dir: string,
	homes: readonly string[],
	platform: PathPlatform,
): string | undefined {
	let called = resolve(path);
	for (let below = canonical; below !== dir; below = dirname(below)) {
		if (dirname(called) === called || !sameSegment(basename(called), basename(below), platform)) return undefined;
		called = dirname(called);
	}
	return isLegacyRoot(called, homes, platform) ? called : undefined;
}

function* movedOnce(path: string, platform: PathPlatform, firstMissing: FirstMissing): Walk<MovedPath | undefined> {
	const canonical = ((yield { op: "canonical", path }) as string | undefined) ?? resolve(path);
	const stop = dirname(homedir());
	const missing = firstMissing(canonical);
	// A home below the missing folder is where the walk has to stop, so it goes through every name then.
	const start = missing === undefined || (stop + sep).startsWith(missing + sep) ? canonical : missing;
	for (let dir = dirname(start); ; dir = dirname(dir)) {
		const read = (yield { op: "json", file: breadcrumbFile(dir) }) as TrustedJson | undefined;
		const breadcrumb = parsedBreadcrumb(dir, read?.value);
		// The listed-prefix match comes first: a breadcrumb that lists nothing this path is under never makes the
		// walk touch the folder it names.
		const match = breadcrumb && movedMatch(dir, breadcrumb, canonical, platform);
		const homes = match ? yield* homeSpellings() : [];
		if (
			match &&
			movedToInHome(dir, breadcrumb, homes, platform) &&
			trustedFolder(
				dir,
				(yield { op: "folder", path: dir, follow: isLegacyRoot(dir, homes, platform) }) as FolderReply | undefined,
				read,
			) &&
			trustedBreadcrumb(
				dir,
				breadcrumb,
				((yield { op: "json", file: homeMarkerFile(breadcrumb.movedTo) }) as TrustedJson | undefined)?.value,
				platform,
			)
		) {
			// The re-used decision is recorded before the breadcrumb is remembered, so no text fallback in this call can
			// refuse a prefix the walk just found live again.
			const gitEntry = gitEntryOf(dir, match.prefix);
			let reused = false;
			if (gitEntry !== undefined) {
				const key = prefixKey(dir, breadcrumb, match.prefix);
				const answer = yield { op: "exists", path: gitEntry };
				// A .git check that cannot answer keeps this process's last answer for the prefix; with none, the prefix is
				// treated as the text fallback treats it: not re-used. Accepted (sixth review LOW-2): a remembered "re-used"
				// does not expire by itself. If that worktree's .git is removed and the next calls' breadcrumb steps time out
				// before any probe of the prefix answers, those calls still allow it; the first call whose walk reaches the
				// .git check corrects the answer. Any other default would refuse a live worktree again (fifth review M-1).
				if (typeof answer === "boolean") rememberReused(key, answer);
				reused = typeof answer === "boolean" ? answer : (rememberedReused(key) ?? false);
			}
			rememberTrustedBreadcrumb(
				dir,
				calledSpelling(path, canonical, dir, homes, platform),
				breadcrumb,
				homes,
				platform,
			);
			if (!reused) return match.moved;
		}
		if (dir === stop || dirname(dir) === dir) return undefined;
	}
}

/**
 * The single decision both resolvers drive (senpi#2898): canonicalize the path, walk its ancestors for a breadcrumb
 * listing it, trust that breadcrumb only when its home's marker matches, and follow up to `MAX_HOPS` moves. Every I/O
 * is a yielded step, so the sync and async resolvers cannot disagree on the order. They differ on a failure, see `failedReply`.
 */
export function* movedPathWalk(
	path: string,
	platform: PathPlatform,
	firstMissing: FirstMissing = () => undefined,
): Walk<MovedPath | undefined> {
	let found: MovedPath | undefined;
	for (let hop = 0; hop < MAX_HOPS; hop++) {
		const next = yield* movedOnce(found?.mappedPath ?? path, platform, firstMissing);
		if (!next) break;
		found = found ? { ...next, oldRoot: found.oldRoot } : next;
	}
	return found;
}

/**
 * Whether this computer has a folder the OmO desktop moved: a breadcrumb the guard trusts sits at one of the legacy
 * data roots under the user's home (`~/.t3`, `~/.omo-app`). Network paths are judged only while this holds
 * (senpi#9445). Every step is yielded, so a failed or unfinished lookup is the caller's to refuse (senpi#9424). An
 * untrusted breadcrumb is not reported here, because finding the log's place is synchronous work; the walk of a path
 * below it reports it.
 */
export function* movedFolderWalk(platform: PathPlatform): Walk<boolean> {
	for (const name of LEGACY_ROOT_NAMES) {
		const root = join(homedir(), name);
		const read = (yield { op: "json", file: breadcrumbFile(root) }) as TrustedJson | undefined;
		const parsed = parseMovedBreadcrumb(read?.value);
		if (read === undefined || parsed.kind !== "valid") continue;
		const { breadcrumb } = parsed;
		if (!isInHome(breadcrumb, yield* homeSpellings(), platform)) continue;
		const folder = (yield { op: "folder", path: root, follow: true }) as FolderReply | undefined;
		if (folder === undefined || folderProblem(folder, read) !== undefined) continue;
		const marker = (yield { op: "json", file: homeMarkerFile(breadcrumb.movedTo) }) as TrustedJson | undefined;
		if (isBoundToHome(root, breadcrumb, marker?.value, platform)) return true;
	}
	return false;
}
