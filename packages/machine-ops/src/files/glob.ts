import { spawn } from "node:child_process";
import { constants, type Dirent } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import path from "node:path";
import { MachineOpError } from "../errors.ts";
import type { GlobResult } from "../types.ts";
import { canonicalizeFilesystemPath } from "../policy/filesystem.ts";
import { identityWalk } from "./identity-walk.ts";
import { type ProtectedDirs, type WalkGuard, walkGuard } from "./privacy-protected.ts";
import { createSmallest } from "./smallest.ts";

/** `walk`: the first `limit` matches the walk finds. `sorted`: the `limit` smallest of all visible matches (#1508). */
export type GlobOrder = "walk" | "sorted";

/** Where the matches go: walk order stops at the limit; sorted order keeps the smallest and counts the rest. */
function collector(limit: number, order: GlobOrder) {
	const walked: { path: string }[] = [];
	const pick = createSmallest(limit);
	return {
		full: () => order === "walk" && walked.length >= limit,
		add(p: string) {
			if (order === "walk") walked.push({ path: p });
			else pick.offer(p);
		},
		result: (): GlobResult =>
			order === "walk"
				? { entries: walked, truncated: walked.length >= limit }
				: { entries: pick.result().map((p) => ({ path: p })), truncated: pick.seen > limit },
	};
}

/** Resolves the `fd` binary; undefined means fd is unavailable. */
export type FdResolver = () => Promise<string | undefined>;

const DEFAULT_LIMIT = 1000;
const NO_REQUIRE_GIT = "--no-require-git";
const WALK_SKIP = new Set([".git", "node_modules"]);

async function pathExists(filePath: string): Promise<boolean> {
	try {
		await access(filePath, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

async function isMissing(dir: string): Promise<boolean> {
	try {
		await stat(dir);
		return false;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ENOENT" || code === "ENOTDIR";
	}
}

/** Look `fd` (or Debian's `fdfind`) up on PATH. */
async function findFdOnPath(): Promise<string | undefined> {
	const names = process.platform === "win32" ? ["fd.exe"] : ["fd", "fdfind"];
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		if (!dir) continue;
		for (const name of names) {
			const candidate = path.join(dir, name);
			try {
				await access(candidate, constants.X_OK);
				return candidate;
			} catch {
				// Not here.
			}
		}
	}
	return undefined;
}

/**
 * The fd search the built-in find/glob tools have always run: gitignore-aware inside a repository (parent
 * .gitignore rules stop at nested repo boundaries), `--no-require-git` outside one, hidden files included, and a
 * path-containing pattern matched against the full path. Error text is the tool's own.
 *
 * An fd older than 8.7 (Debian 12, Ubuntu 22.04) rejects `--no-require-git`. The search then runs once more without it:
 * such an fd cannot apply .gitignore outside a repository, so ignored files are listed too.
 */
function runFdGlob(
	fdPath: string,
	pattern: string,
	searchPath: string,
	limit: number,
	signal: AbortSignal,
	guard: WalkGuard,
	order: GlobOrder,
	withoutFlag = false,
): Promise<GlobResult> {
	return (async () => {
		const args: string[] = ["--glob", "--color=never", "--hidden"];
		const walk = await identityWalk(searchPath);
		// Preserve ENOENT for a missing search root rather than reporting a missing fd executable.
		await stat(walk.start);
		for (const glob of walk.globs) args.push("--exclude", glob);
		// A leading '/' anchors an exclude to the search root.
		for (const excluded of guard.excluded) args.push("--exclude", `/${excluded}`);
		// fd normally ignores .gitignore outside git repos, so keep --no-require-git there. Inside repos, use fd's
		// default git-aware behavior so parent .gitignore rules stop at nested repo boundaries:
		// https://github.com/earendil-works/pi/issues/5960
		let insideGitRepo = false;
		for (let current = searchPath; ;) {
			if (await pathExists(path.join(current, ".git"))) {
				insideGitRepo = true;
				break;
			}
			const parent = path.dirname(current);
			if (parent === current) break;
			current = parent;
		}
		const gitignoreFlag = !insideGitRepo && !withoutFlag;
		if (gitignoreFlag) args.push(NO_REQUIRE_GIT);
		// Sorted order reads every match (fd has no sorted walk), keeping only the smallest `limit` of them.
		if (order === "walk") args.push("--max-results", String(limit));

		// fd --glob matches against the basename unless --full-path is set; in --full-path mode it matches against
		// the absolute candidate path, so a path-containing pattern like 'src/**/*.spec.ts' needs a leading '**/'.
		let effectivePattern = pattern;
		if (pattern.includes("/")) {
			args.push("--full-path");
			if (!pattern.startsWith("/") && !pattern.startsWith("**/") && pattern !== "**") {
				effectivePattern = `**/${pattern}`;
			}
			// fd matches full paths using native separators on Windows.
			if (process.platform === "win32") effectivePattern = effectivePattern.replaceAll("/", String.raw`[/\\]`);
		}
		args.push("--", effectivePattern, searchPath);
		if (signal.aborted) throw new MachineOpError("aborted", "Operation aborted");

		const out = collector(limit, order);
		const child = spawn(fdPath, args, { cwd: walk.start, stdio: ["ignore", "pipe", "pipe"] });
		const rl = createInterface({ input: child.stdout });
		// A failed spawn (ENOENT, EACCES) never closes stdout under Bun: it ends the read here and is thrown after.
		let spawnError: Error | undefined;
		const exited = new Promise<number | null>((resolve) => {
			child.on("error", (error) => {
				spawnError = error;
				rl.close();
				resolve(null);
			});
			child.on("close", (code) => resolve(code));
		});
		const onAbort = () => {
			rl.close();
			// A child whose spawn failed has no pid; kill() on it would signal our own process group.
			if (child.pid !== undefined && !child.killed) child.kill();
		};
		signal.addEventListener("abort", onAbort, { once: true });
		let stderr = "";
		child.stderr?.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		let printed = false;
		try {
			// Lines are taken one at a time (the read waits while a line is checked), so a hidden path is dropped before it
			// can take a place among the smallest, and nothing beyond the kept matches is held.
			for await (const rawLine of rl) {
				if (signal.aborted) break;
				const line = rawLine.replace(/\r$/, "").trim();
				if (!line) continue;
				printed = true;
				if (!walk.hidden(await canonicalizeFilesystemPath(path.resolve(searchPath, line)))) out.add(line);
			}
			const code = await exited;
			if (spawnError !== undefined)
				throw new MachineOpError("io_error", `Failed to run fd: ${spawnError.message}`, { cause: spawnError });
			if (signal.aborted) throw new MachineOpError("aborted", "Operation aborted");
			if (code !== 0 && !printed) {
				if (gitignoreFlag && stderr.includes(NO_REQUIRE_GIT)) {
					return await runFdGlob(fdPath, pattern, searchPath, limit, signal, guard, order, true);
				}
				const message = stderr.trim() || `fd exited with code ${code}`;
				throw new MachineOpError((await isMissing(searchPath)) ? "not_found" : "io_error", message);
			}
		} finally {
			signal.removeEventListener("abort", onAbort);
			rl.close();
			// A read that ended early (an abort, a failed path check) leaves no fd behind.
			if (child.pid !== undefined && !child.killed && child.exitCode === null) child.kill();
		}
		return out.result();
	})();
}

/** Glob syntax (`**`, `*`, `?`, `{a,b}`, `[...]`) to a whole-string regular expression over `/`-separated paths. */
export function globToRegExp(glob: string): RegExp {
	let source = "";
	let braceDepth = 0;
	for (let index = 0; index < glob.length; index += 1) {
		const char = glob[index];
		if (char === "*") {
			if (glob[index + 1] === "*") {
				const slashFollows = glob[index + 2] === "/";
				source += slashFollows ? "(?:.*/)?" : ".*";
				index += slashFollows ? 2 : 1;
			} else source += "[^/]*";
		} else if (char === "?") source += "[^/]";
		else if (char === "{") {
			braceDepth += 1;
			source += "(?:";
		} else if (char === "}" && braceDepth > 0) {
			braceDepth -= 1;
			source += ")";
		} else if (char === "," && braceDepth > 0) source += "|";
		else if (char === "[") {
			const close = glob.indexOf("]", index + 1);
			if (close === -1) source += "\\[";
			else {
				source += `[${glob
					.slice(index + 1, close)
					.replace(/^!/, "^")
					.replace(/\\/g, "\\\\")}]`;
				index = close;
			}
		} else source += char.replace(/[.+^$()|\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`);
}

/** Pure-Node fallback when no fd exists: skips .git and node_modules, does not read .gitignore. */
async function walkGlob(
	pattern: string,
	searchPath: string,
	limit: number,
	signal: AbortSignal,
	guard: WalkGuard,
	order: GlobOrder,
): Promise<GlobResult> {
	const matcher = globToRegExp(pattern.replace(/^\.\//, ""));
	const matchBasename = !pattern.includes("/");
	const out = collector(limit, order);
	const pending = [searchPath];
	const walk = await identityWalk(searchPath);
	await stat(searchPath);
	while (pending.length > 0 && !out.full()) {
		if (signal.aborted) throw new MachineOpError("aborted", "Operation aborted");
		const dir = pending.shift() as string;
		let dirents: Dirent[];
		try {
			dirents = await readdir(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const dirent of dirents) {
			if (WALK_SKIP.has(dirent.name)) continue;
			const full = path.join(dir, dirent.name);
			if (walk.hidden(path.resolve(walk.start, path.relative(searchPath, full)))) continue;
			if (dirent.isSymbolicLink() && walk.hidden(await canonicalizeFilesystemPath(full))) continue;
			const relative = path.relative(searchPath, full).split(path.sep).join("/");
			if (matcher.test(matchBasename ? dirent.name : relative)) {
				out.add(full);
				if (out.full()) break;
			}
			if (dirent.isDirectory() && !guard.skips(full)) pending.push(full);
		}
	}
	return out.result();
}

export async function localGlob(
	pattern: string,
	searchPath: string,
	limit: number | undefined,
	signal: AbortSignal,
	resolveFd: FdResolver | undefined,
	protectedDirs: ProtectedDirs,
	order: GlobOrder = "walk",
): Promise<GlobResult> {
	const effectiveLimit = limit ?? DEFAULT_LIMIT;
	const guard = walkGuard(searchPath, protectedDirs);
	if (resolveFd !== undefined) {
		const fdPath = await resolveFd();
		if (signal.aborted) throw new MachineOpError("aborted", "Operation aborted");
		if (!fdPath) throw new MachineOpError("io_error", "fd is not available and could not be downloaded");
		return runFdGlob(fdPath, pattern, searchPath, effectiveLimit, signal, guard, order);
	}
	const fdPath = await findFdOnPath();
	if (fdPath !== undefined) return runFdGlob(fdPath, pattern, searchPath, effectiveLimit, signal, guard, order);
	return walkGlob(pattern, searchPath, effectiveLimit, signal, guard, order);
}
