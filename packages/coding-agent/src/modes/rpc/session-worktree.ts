import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

export interface SessionWorktree {
	readonly worktree?: string;
	readonly branch?: string;
}

// A checkout can disappear during a listing. Never wait on a pipe or load an unbounded
// file from a project to answer an observation. A missing field does not invalidate a row.
async function metadataLine(path: string): Promise<string | undefined> {
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		if (!(await file.stat()).isFile()) return undefined;
		const bytes = Buffer.alloc(4097);
		const { bytesRead } = await file.read(bytes);
		if (bytesRead === bytes.length) return undefined;
		const value = bytes.toString("utf8", 0, bytesRead).replace(/\r?\n$/, "");
		return /[\r\n\0]/.test(value) ? undefined : value;
	} finally {
		await file.close();
	}
}

async function readHead(root: string, git: string): Promise<SessionWorktree> {
	const head = await metadataLine(join(git, "HEAD"));
	if (head === undefined) return {};
	if (/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(head)) return { worktree: root };
	const prefix = "ref: refs/heads/";
	if (!head.startsWith(prefix)) return {};
	const branch = head.slice(prefix.length);
	// Reftable repositories have a placeholder HEAD. Do not report it as a branch or spawn git.
	if (branch === ".invalid") return { worktree: root };
	if (
		!branch ||
		branch.startsWith("-") ||
		branch.endsWith(".") ||
		branch.includes("..") ||
		branch.includes("@{") ||
		/[\x00-\x20\x7f~^:?*[\\]/.test(branch) ||
		branch.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
	)
		return {};
	return { worktree: root, branch };
}

/** A request owns the cache, including negative results and shared parent traversals. */
export async function sessionWorktrees(cwds: Iterable<string>): Promise<Map<string, SessionWorktree>> {
	const directories = new Map<string, Promise<SessionWorktree>>();
	function lookup(dir: string): Promise<SessionWorktree> {
		const existing = directories.get(dir);
		if (existing) return existing;
		const pending = inspect(dir);
		directories.set(dir, pending);
		return pending;
	}
	async function inspect(dir: string): Promise<SessionWorktree> {
		const marker = join(dir, ".git");
		const stat = await lstat(marker).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return undefined;
		});
		if (!stat) {
			const parent = dirname(dir);
			return parent === dir ? {} : lookup(parent);
		}
		if (stat.isDirectory()) return readHead(dir, marker);
		if (!stat.isFile()) return {};
		const target = /^gitdir: (.+)$/.exec((await metadataLine(marker)) ?? "")?.[1];
		return target ? readHead(dir, resolve(dir, target)) : {};
	}

	const unique = new Set(cwds);
	const remaining = unique.values();
	const result = new Map<string, SessionWorktree>();
	async function worker() {
		for (const cwd of remaining) {
			if (!isAbsolute(cwd)) continue;
			try {
				result.set(cwd, await lookup(await realpath(cwd)));
			} catch {
				// An unreadable checkout supplies no metadata, including on refresh.
				result.set(cwd, {});
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(unique.size, 8) }, worker));
	return result;
}
