import type { BigIntStats } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { networkRoot } from "../../../../utils/network-root.ts";
import { realpathWithoutOpenWith } from "../../../../utils/realpath-without-open.ts";
import { currentPathFacts, longestLookup } from "./path-facts.ts";
import { shellPathWords } from "./shell-path-words.ts";

export type AlwaysScope = "file" | "directory";

export function toParentDirectoryPattern(inputPath: string, scope: AlwaysScope, originalPath = inputPath): string {
	if (inputPath === "~" || inputPath === "$HOME") {
		return `${inputPath}/*`;
	}
	// A command that names the root is no reason to remember every path on the machine.
	if (scope === "file" && inputPath === path.parse(inputPath).root) return inputPath;
	if (scope === "directory" || /[\\/]$/.test(originalPath)) {
		return inputPath.endsWith("/") || inputPath.endsWith("\\") ? `${inputPath}*` : `${inputPath}/*`;
	}
	if (inputPath.endsWith("/") || inputPath.endsWith("\\")) {
		return `${inputPath}*`;
	}
	const parentPattern = inputPath.replace(/[\\/][^\\/]+$/, "/*");
	if (parentPattern.replaceAll("\\", "/") === `${path.parse(inputPath).root.replaceAll("\\", "/")}*`) {
		return inputPath;
	}
	return parentPattern;
}

export function expandHome(inputPath: string): string {
	if (inputPath === "~") {
		return os.homedir();
	}
	if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
		return path.join(os.homedir(), inputPath.slice(2));
	}
	if (inputPath.startsWith("$HOME/") || inputPath.startsWith("$HOME\\")) {
		return path.join(os.homedir(), inputPath.slice(6));
	}
	if (inputPath === "$HOME") {
		return os.homedir();
	}
	return inputPath;
}

/** The resolved target if it is external, shared by classification and the permission request. */
export function resolveExternalPath(inputPath: string, cwd: string): string | undefined {
	const expandedPath = expandHome(inputPath);
	// A network root names another host: external by its text alone, never probed (senpi#6509).
	if (networkRoot(expandedPath)) {
		const target = path.win32.resolve(expandedPath);
		const base = path.win32.resolve(cwd).toLowerCase();
		const folded = target.toLowerCase();
		return folded === base || folded.startsWith(base.endsWith("\\") ? base : `${base}\\`) ? undefined : target;
	}
	// Resolution must never open(2) a component (autofs triggers block, execute-only dirs EACCES):
	// realpathWithoutOpen walks lstat/readlink only, exactly what the classifier needs.
	const facts = currentPathFacts();
	const normalizedCwd = realpathWithoutOpenWith(cwd, facts.walkIo);
	const absolutePath = path.isAbsolute(expandedPath) ? expandedPath : path.resolve(normalizedCwd, expandedPath);
	const normalizedTarget = realpathWithoutOpenWith(absolutePath, facts.walkIo);

	// On Windows a folder given without a drive is on the current one, where a relative path resolves to.
	for (const base of [normalizedCwd, path.resolve(normalizedCwd)]) {
		if (normalizedTarget === base || normalizedTarget.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) {
			return undefined;
		}
	}

	// Case-preserving spellings can name the same directory on a case-insensitive volume.
	// stat compares filesystem identity without opening a directory (unlike Bun's realpath).
	// Walk through missing descendants to their existing ancestor; never lowercase names,
	// since two differently cased directories can be distinct on a case-sensitive volume.
	let cwdIdentity: BigIntStats;
	try {
		cwdIdentity = facts.stat(normalizedCwd);
	} catch {
		return normalizedTarget;
	}
	let ancestor = longestLookup(normalizedTarget);
	for (;;) {
		try {
			const identity = facts.stat(ancestor);
			if (identity.dev === cwdIdentity.dev && identity.ino === cwdIdentity.ino) return undefined;
		} catch {
			// A missing or inaccessible component does not establish containment.
		}
		const parent = path.dirname(ancestor);
		if (parent === ancestor) return normalizedTarget;
		ancestor = parent;
	}
}

export function isExternalPath(inputPath: string, cwd: string): boolean {
	return resolveExternalPath(inputPath, cwd) !== undefined;
}

/** The paths outside `cwd` a shell command names, read the way the command rules read it. */
export function extractExternalPaths(command: string, cwd: string): string[] {
	return shellPathWords(command, cwd).filter((value) => isExternalPath(value, cwd));
}
