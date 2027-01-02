import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { canonicalizePathStrict } from "../utils/paths.ts";

/** The folder a file belongs to: `dir`, a parent of the file's path, and `limit` when less than all of it may be read. */
export interface OwnerFolder {
	readonly dir: string;
	readonly limit?: string;
	/** The home directory as it is spelled, so that links written through that spelling are understood. */
	readonly home?: string;
}

export type OwnedTextFile =
	| { readonly kind: "text"; readonly text: string }
	/** No such file, or not a regular file. */
	| { readonly kind: "absent" }
	/** Not used: `reason` completes the sentence "was not loaded: ...", `at` is the refused file or the link on its path. */
	| { readonly kind: "refused"; readonly reason: string; readonly at: string };

type Refused = Extract<OwnedTextFile, { kind: "refused" }>;

const OUTSIDE = "it links to a file outside its project";
const CHANGED = "it changed while it was opened";
const CIRCLE = "its links form a circle";
const GIT_FOLDER = "it links into a .git folder";
const MAX_LINKS = 40;

/**
 * Reads a text file only when it really lies in its owner's folder (`undefined`: the user's own global file, which may be
 * a link to anywhere). Links are followed one at a time, and one that leads out is refused before its target is looked
 * at. Anything unclear is refused.
 *
 * The file is opened once and compared with the checked place. Where the system names the opened file's own path, that
 * path decides.
 */
export function readOwnedTextFile(path: string, owner: OwnerFolder | undefined): OwnedTextFile {
	let fd: number | undefined;
	try {
		const real = owner === undefined ? canonicalizePathStrict(path) : locate(path, owner);
		if (typeof real !== "string") return real;
		if (!statSync(real).isFile()) return { kind: "absent" };
		// O_NONBLOCK: a named pipe put here since the check must not make the open wait for a writer.
		fd = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const opened = fstatSync(fd, { bigint: true });
		const named = statSync(real, { bigint: true });
		if (!opened.isFile() || named.dev !== opened.dev || named.ino !== opened.ino) return refused(CHANGED, path);
		if (owner !== undefined && (openedPath(fd) ?? real) !== real) return refused(CHANGED, path);
		if (canonicalizePathStrict(real) !== real) return refused(CHANGED, path);
		return { kind: "text", text: readFileSync(fd, "utf-8") };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (fd === undefined && (code === "ENOENT" || code === "ENOTDIR")) return { kind: "absent" };
		return refused(`it could not be read (${code ?? String(error)})`, path);
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function refused(reason: string, at: string): Refused {
	return { kind: "refused", reason, at };
}

/** Where the opened file really is, or undefined on a system that does not say. */
function openedPath(fd: number): string | undefined {
	if (process.platform !== "linux") return undefined;
	try {
		return readlinkSync(`/proc/self/fd/${fd}`);
	} catch {
		return undefined;
	}
}

/**
 * The real path of a file. Every part of the path, and of the links on it, is taken by itself, with `..` counted from the
 * folder really reached, as the system does it. A part that leads out of the owner's folder ends the walk.
 */
function locate(path: string, owner: OwnerFolder): string | Refused {
	const base = canonicalizePathStrict(owner.dir);
	const limit = owner.limit === undefined ? base : canonicalizePathStrict(owner.limit);
	if (!isInside(owner.dir, path)) return refused(OUTSIDE, path);
	const own = relative(owner.dir, path).split(sep).filter(Boolean);
	const fromLinks: string[] = [];
	let spelled = owner.dir;
	let current = base;
	let links = 0;
	while (fromLinks.length > 0 || own.length > 0) {
		const ofPath = fromLinks.length === 0;
		const name = (ofPath ? own.shift() : fromLinks.shift()) as string;
		if (ofPath) spelled = join(spelled, name);
		if (name === ".") continue;
		if (name === "..") {
			if (current === base) return refused(OUTSIDE, spelled);
			current = dirname(current);
			continue;
		}
		const next = join(current, name);
		const entry = lstatSync(next);
		if (entry.isSymbolicLink()) {
			if (++links > MAX_LINKS) return refused(CIRCLE, spelled);
			const target = linkTarget(readlinkSync(next), base, owner);
			if (target === undefined) return refused(OUTSIDE, spelled);
			if (target.fromBase) current = base;
			fromLinks.unshift(...target.parts);
			continue;
		}
		if (!entry.isDirectory() && (fromLinks.length > 0 || own.length > 0)) {
			throw Object.assign(new Error(`not a directory: ${next}`), { code: "ENOTDIR" });
		}
		current = next;
	}
	const real = canonicalizePathStrict(current);
	if (!isInside(limit, real)) return refused(OUTSIDE, spelled);
	const inGitFolder = relative(base, real)
		.split(sep)
		.some((part) => part.toLowerCase() === ".git");
	return links > 0 && inGitFolder ? refused(GIT_FOLDER, spelled) : real;
}

/** The parts a link's text adds to the walk, or undefined when it names a place outside `base`. */
function linkTarget(
	text: string,
	base: string,
	owner: OwnerFolder,
): { readonly fromBase: boolean; readonly parts: string[] } | undefined {
	// Windows may spell an ordinary local target as \\?\C:\...
	const target = text.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "");
	if (!isAbsolute(target)) return { fromBase: false, parts: partsOf(target) };
	const names = [base, owner.dir];
	if (owner.home !== undefined) {
		const inHome = relative(canonicalizePathStrict(owner.home), base);
		if (isInside(canonicalizePathStrict(owner.home), base)) names.push(join(owner.home, inHome));
	}
	for (const name of names) {
		const rest = after(name, target);
		if (rest !== undefined) return { fromBase: true, parts: partsOf(rest) };
	}
	return undefined;
}

function partsOf(path: string): string[] {
	return path.split(process.platform === "win32" ? /[\\/]/ : "/").filter(Boolean);
}

/** What follows `folder` in `target`, by spelling alone and with every `..` kept. */
function after(folder: string, target: string): string | undefined {
	const same = (text: string) => (process.platform === "win32" ? text.replaceAll("/", "\\").toLowerCase() : text);
	const prefix = folder.endsWith(sep) ? folder : `${folder}${sep}`;
	if (same(target) === same(folder)) return "";
	return same(target).startsWith(same(prefix)) ? target.slice(prefix.length) : undefined;
}

/** Whether `path` is `folder` or lies below it, by spelling alone. */
export function isInside(folder: string, path: string): boolean {
	const rest = relative(folder, path);
	return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}
