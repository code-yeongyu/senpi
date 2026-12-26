import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import type { FileFacts } from "@code-yeongyu/senpi-machine-ops";
import { join } from "node:path";
import { MOVED_BREADCRUMB_FILE, type MovedBreadcrumb, parseMovedBreadcrumb } from "./breadcrumb.ts";
import { logGuardEvent } from "./guard-log.ts";
import { fileFacts, type Lookup } from "./lookups.ts";
import { DESKTOP_HOME_MARKER_FILE, type DesktopHomeMarker, parseDesktopHomeMarker } from "./home-marker.ts";
import { matchMovedPrefix, type PathPlatform } from "./path-match.ts";

export interface MovedPath {
	/** The directory holding the breadcrumb (the old data root). */
	readonly oldRoot: string;
	readonly movedTo: string;
	readonly mappedPath: string;
}

export const MAX_HOPS = 3;

/** A breadcrumb or marker is a few hundred bytes; anything larger is not one and is never read. */
const MAX_TRUST_FILE_BYTES = 64 * 1024;

const jsonByFile = new Map<string, { readonly stamp: string; readonly value: unknown }>();

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * Whether a breadcrumb or marker may be believed, from `fstat` of the descriptor it is read through (opened without
 * following a symlink, so the decision and the content are the same file): a regular file of at most
 * `MAX_TRUST_FILE_BYTES`, and on POSIX owned by this user and writable by nobody else, so another local user cannot
 * plant one in a shared folder such as `/tmp` (senpi#2898); a hard link of the user's own breadcrumb there is refused
 * by `trustedFolder`. Windows has no uid/mode to check; there the marker's homeId binding is the only guard.
 */
function trustStamp(stats: FileFacts): string | undefined {
	if (!stats.file || stats.size > MAX_TRUST_FILE_BYTES) return undefined;
	if (process.platform !== "win32" && (stats.uid !== process.getuid?.() || (stats.mode & 0o022) !== 0))
		return undefined;
	return `${stats.mtimeMs}:${stats.size}:${stats.ino}`;
}

/**
 * `O_NONBLOCK` makes opening a FIFO return at once instead of waiting for a writer (a planted
 * `mkfifo /tmp/omo-desktop-moved.json` would otherwise hang every walk through `/tmp`); `fstat` then rejects it. It has
 * no effect on regular files. Where the platform has no `O_NONBLOCK` (Windows), an `lstat` refuses non-regular files
 * before the open.
 */
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const NEEDS_LSTAT_FIRST = constants.O_NONBLOCK === undefined;

function remembered(file: string, stamp: string, read: () => string): unknown {
	const cached = jsonByFile.get(file);
	if (cached?.stamp === stamp) return cached.value;
	const value = parseJson(read());
	jsonByFile.set(file, { stamp, value });
	return value;
}

/** A trusted file's parsed JSON and which file it was (`dev:ino`), so a later step can require the same file. */
export interface TrustedJson {
	readonly value: unknown;
	readonly identity: string;
}

const fileIdentity = (stats: Pick<FileFacts, "dev" | "ino">): string => `${stats.dev}:${stats.ino}`;

/** One small JSON file the guard may trust, re-read only when it changed; `undefined` when absent, unreadable or untrusted. */
export function readJsonFileSync(file: string): TrustedJson | undefined {
	let fd: number;
	try {
		if (NEEDS_LSTAT_FIRST && !lstatSync(file).isFile()) return undefined;
		fd = openSync(file, OPEN_FLAGS);
	} catch {
		return undefined;
	}
	try {
		const stats = fstatSync(fd);
		const stamp = trustStamp(fileFacts(stats));
		if (stamp === undefined) return undefined;
		const value = remembered(file, stamp, () => {
			const buffer = Buffer.alloc(stats.size);
			return buffer.toString("utf8", 0, readSync(fd, buffer, 0, stats.size, 0));
		});
		return { value, identity: fileIdentity(stats) };
	} finally {
		closeSync(fd);
	}
}

/**
 * The failures that are an answer (senpi#9424): nothing exists there, or a file stands where a folder would have to be, so
 * nothing can exist below it. Every other failure leaves the question open.
 */
export const isAbsent = (error: unknown): boolean => {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
};

function undefinedIfAbsent(error: unknown): undefined {
	if (!isAbsent(error)) throw error;
	return undefined;
}

export async function readJsonFileAsync(file: string, ask: Lookup): Promise<TrustedJson | undefined> {
	const found = await ask("read", file, MAX_TRUST_FILE_BYTES).catch(undefinedIfAbsent);
	const stamp = found && trustStamp(found.facts);
	if (!found || stamp === undefined) return undefined;
	const value = remembered(file, stamp, () => found.text ?? "");
	return { value, identity: fileIdentity(found.facts) };
}

export const breadcrumbFile = (dir: string): string => join(dir, MOVED_BREADCRUMB_FILE);
export const homeMarkerFile = (movedTo: string): string => join(movedTo, DESKTOP_HOME_MARKER_FILE);

function ignoreBreadcrumb(file: string, reason: string): undefined {
	logGuardEvent("debug", "breadcrumb_ignored", { file, reason });
	return undefined;
}

/** Whether the breadcrumb names a home under the user's home; see `movedToInHome`. */
export const isInHome = (breadcrumb: MovedBreadcrumb, homes: readonly string[], platform: PathPlatform): boolean =>
	homes.some((home) => matchMovedPrefix(breadcrumb.movedTo, home, [[]], platform));

/**
 * Every OmO desktop data home lives under the user's home (`~/.omo/desktop`, `~/.omo-app`; plan 1.1), so a
 * breadcrumb naming anywhere else is ignored before the walk touches that folder: a committed or planted breadcrumb
 * can never make the guard open a network or automount path. `homes` holds the home as `os.homedir()` spells it and
 * as its realpath, so a desktop that writes `movedTo` realpath'd on a host whose `$HOME` is a symlink (or macOS
 * `/tmp` vs `/private/tmp`) still names a home under the user's.
 */
export function movedToInHome(
	dir: string,
	breadcrumb: MovedBreadcrumb,
	homes: readonly string[],
	platform: PathPlatform,
): boolean {
	if (isInHome(breadcrumb, homes, platform)) return true;
	ignoreBreadcrumb(breadcrumbFile(dir), "movedTo is outside the user's home");
	return false;
}

/** `dev:ino` of the file at `file`, opened without following a link; `undefined` when it cannot be opened. */
export async function fileIdentityAsync(file: string, ask: Lookup): Promise<string | undefined> {
	const found = await ask("read", file, 0).catch(undefinedIfAbsent);
	return found && fileIdentity(found.facts);
}

/**
 * The `folder` step's answer. The async probe (every tool call) examines the walked folder at its realpath and reports
 * the identity of the breadcrumb found there (`bound`). The synchronous resolver serves only synchronous callers on
 * the session path, which may not take on new synchronous work, so it answers with the folder's own stats and leaves
 * the read unbound (senpi#2934).
 */
export interface FolderReply {
	readonly stats: FileFacts;
	readonly bound: boolean;
	readonly breadcrumbIdentity?: string | undefined;
}

/**
 * Whether the folder holding a matched breadcrumb may hold one (sixth review LOW-1): on POSIX a directory this user owns
 * that nobody else can write, so a breadcrumb linked or written into a shared folder such as `/tmp` is ignored, while
 * the owner's own breadcrumb keeps working with extra hard links (backups made with `cp -al` or `rsync --link-dest`).
 * `stats` follows a symlink only at a legacy root directly under the home: when the path's canonicalization fails the
 * walk meets a symlinked old root (`~/.t3`) by its own spelling, and the owner and mode of the folder it names decide
 * (seventh review LOW-B); nobody else can repoint a link inside the user's own home. Anywhere else `stats` is the
 * link's own `lstat`, so a symlink is refused: another user could repoint it between the breadcrumb read and this
 * check. A folder that could not be examined is untrusted. Windows has no uid/mode to check.
 */
export function trustedFolder(dir: string, folder: FolderReply | undefined, read: TrustedJson | undefined): boolean {
	if (folder === undefined || read === undefined) return false;
	const problem = folderProblem(folder, read);
	if (problem === undefined) return true;
	ignoreBreadcrumb(breadcrumbFile(dir), problem);
	return false;
}

/** Why the folder may not hold the breadcrumb that was read, or `undefined` when it may; see `trustedFolder`. */
export function folderProblem(folder: FolderReply, read: TrustedJson): string | undefined {
	if (process.platform === "win32") return undefined;
	const { stats } = folder;
	const owned = stats.directory && stats.uid === process.getuid?.() && (stats.mode & 0o022) === 0;
	// senpi#2934: where the resolver bound the read to the folder that passed, the breadcrumb there must be the file
	// that was read, so a link above the folder repointed between the read and this check cannot pair the two.
	const sameFile = !folder.bound || folder.breadcrumbIdentity === read.identity;
	if (!owned) return "its folder is shared or not the user's";
	return sameFile ? undefined : "the breadcrumb read is not the one in the folder that was checked";
}

export function parsedBreadcrumb(dir: string, raw: unknown): MovedBreadcrumb | undefined {
	if (raw === undefined) return undefined;
	const parsed = parseMovedBreadcrumb(raw);
	return parsed.kind === "valid" ? parsed.breadcrumb : ignoreBreadcrumb(breadcrumbFile(dir), parsed.reason);
}

/**
 * A breadcrumb is bound to a real desktop home: `movedTo` lies outside the breadcrumb's folder and holds the
 * desktop's ownership marker with the breadcrumb's `homeId`. The marker is immutable and its `origin.from` names only
 * a home's first source, so a later hop cannot be checked against it; the binding is the homeId (plan section 2).
 */
export function trustedBreadcrumb(
	dir: string,
	breadcrumb: MovedBreadcrumb,
	markerRaw: unknown,
	platform: PathPlatform,
): MovedBreadcrumb | undefined {
	if (movedIntoItself(dir, breadcrumb, platform))
		return ignoreBreadcrumb(breadcrumbFile(dir), "movedTo is the breadcrumb's own folder or inside it");
	const marker = parseDesktopHomeMarker(markerRaw);
	if (marker.kind === "newer") {
		logGuardEvent("warn", "marker_newer", {
			file: homeMarkerFile(breadcrumb.movedTo),
			schemaVersion: String(marker.schemaVersion),
		});
		return undefined;
	}
	if (!isMarkerOf(marker, breadcrumb))
		return ignoreBreadcrumb(breadcrumbFile(dir), "movedTo holds no desktop home marker with this homeId");
	return breadcrumb;
}

const movedIntoItself = (dir: string, breadcrumb: MovedBreadcrumb, platform: PathPlatform): boolean =>
	matchMovedPrefix(breadcrumb.movedTo, dir, [[]], platform) !== undefined;

const isMarkerOf = (marker: DesktopHomeMarker, breadcrumb: MovedBreadcrumb): boolean =>
	marker.kind === "valid" && marker.homeId === breadcrumb.homeId;

/** The decision of `trustedBreadcrumb` without a log line. */
export const isBoundToHome = (
	dir: string,
	breadcrumb: MovedBreadcrumb,
	markerRaw: unknown,
	platform: PathPlatform,
): boolean => !movedIntoItself(dir, breadcrumb, platform) && isMarkerOf(parseDesktopHomeMarker(markerRaw), breadcrumb);

/** The listed prefix `canonical` lies under, with its mapped path; the caller still checks the prefix is not live again. */
export function movedMatch(
	dir: string,
	breadcrumb: MovedBreadcrumb,
	canonical: string,
	platform: PathPlatform,
): { readonly prefix: readonly string[]; readonly moved: MovedPath } | undefined {
	const match = matchMovedPrefix(canonical, dir, breadcrumb.moved, platform);
	if (!match) return undefined;
	return {
		prefix: match.prefix,
		moved: { oldRoot: dir, movedTo: breadcrumb.movedTo, mappedPath: join(breadcrumb.movedTo, ...match.remainder) },
	};
}

/** A worktree prefix that holds its own `.git` again belongs to whoever re-created it (a later T3 Code worktree). */
export const gitEntryOf = (oldRoot: string, prefix: readonly string[]): string | undefined =>
	prefix.includes("worktrees") ? join(oldRoot, ...prefix, ".git") : undefined;

export function movedPathReason(moved: MovedPath): string {
	return `This folder moved to ${moved.movedTo}. Use ${moved.mappedPath}.`;
}
