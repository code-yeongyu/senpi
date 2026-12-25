import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type CwdVerdict =
	| { readonly kind: "over_budget"; readonly gitRoot: string | null }
	| { readonly kind: "plain"; readonly gitRoot: string | null }
	| {
			readonly kind: "repository";
			readonly prefix: string;
			readonly gitRoot: string | null;
			readonly index?: string | null;
	  };

export interface CwdVerdictCache {
	get(cwd: string, configKey?: string): CwdVerdict | undefined;
	set(cwd: string, verdict: CwdVerdict, configKey?: string): void;
}

export interface DiskCwdVerdictCacheOptions {
	readonly now?: () => number;
	readonly ttlMs?: number;
	readonly maxEntries?: number;
	readonly nearestGitRoot?: (cwd: string) => string | null;
}

interface StoredEntry {
	readonly kind: CwdVerdict["kind"];
	readonly gitRoot: string | null;
	readonly prefix?: string;
	readonly index?: string | null;
	readonly updatedAtMs: number;
}

interface StoredCache {
	readonly version: 2;
	readonly entries: Record<string, StoredEntry>;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_ENTRIES = 256;

export function nearestGitRoot(cwd: string): string | null {
	let current = resolve(cwd);
	for (;;) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

export function createDiskCwdVerdictCache(
	cachePath: string,
	options: DiskCwdVerdictCacheOptions = {},
): CwdVerdictCache {
	const now = options.now ?? Date.now;
	const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
	const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
	const findGitRoot = options.nearestGitRoot ?? nearestGitRoot;

	return {
		get(cwd, configKey) {
			const resolved = resolve(cwd);
			const key = configKey ? `${resolved}\0${configKey}` : resolved;
			const stored = readCache(cachePath);
			const entry = stored.entries[key];
			if (entry === undefined) return undefined;
			if (now() - entry.updatedAtMs > ttlMs) return undefined;
			const currentGitRoot = findGitRoot(resolved);
			if (entry.gitRoot !== currentGitRoot) return undefined;
			if (entry.kind === "over_budget") return { kind: "over_budget", gitRoot: entry.gitRoot };
			if (entry.kind === "plain") return { kind: "plain", gitRoot: entry.gitRoot };
			return {
				kind: "repository",
				prefix: entry.prefix ?? "",
				gitRoot: entry.gitRoot,
				...(entry.index === undefined ? {} : { index: entry.index }),
			};
		},
		set(cwd, verdict, configKey) {
			const resolved = resolve(cwd);
			const key = configKey ? `${resolved}\0${configKey}` : resolved;
			const stored = readCache(cachePath);
			const entries: Record<string, StoredEntry> = { ...stored.entries };
			entries[key] = {
				kind: verdict.kind,
				gitRoot: verdict.gitRoot,
				...(verdict.kind === "repository" ? { prefix: verdict.prefix } : {}),
				...(verdict.kind === "repository" ? { index: verdict.index ?? null } : {}),
				updatedAtMs: now(),
			};
			const trimmed = pruneEntries(entries, maxEntries);
			writeCacheAtomic(cachePath, { version: 2, entries: trimmed });
		},
	};
}

function readCache(cachePath: string): StoredCache {
	try {
		const parsed: unknown = JSON.parse(readFileSync(cachePath, "utf8"));
		if (!isStoredCache(parsed)) return { version: 2, entries: {} };
		return parsed;
	} catch {
		return { version: 2, entries: {} };
	}
}

function isStoredCache(value: unknown): value is StoredCache {
	if (typeof value !== "object" || value === null) return false;
	if (Reflect.get(value, "version") !== 2) return false;
	const entries = Reflect.get(value, "entries");
	if (typeof entries !== "object" || entries === null || Array.isArray(entries)) return false;
	for (const entry of Object.values(entries)) {
		if (!isStoredEntry(entry)) return false;
	}
	return true;
}

function isStoredEntry(value: unknown): value is StoredEntry {
	if (typeof value !== "object" || value === null) return false;
	const kind = Reflect.get(value, "kind");
	const gitRoot = Reflect.get(value, "gitRoot");
	const updatedAtMs = Reflect.get(value, "updatedAtMs");
	const prefix = Reflect.get(value, "prefix");
	const index = Reflect.get(value, "index");
	return (
		(kind === "over_budget" || kind === "plain" || kind === "repository") &&
		(gitRoot === null || typeof gitRoot === "string") &&
		typeof updatedAtMs === "number" &&
		Number.isFinite(updatedAtMs) &&
		(prefix === undefined || typeof prefix === "string") &&
		(index === undefined || index === null || typeof index === "string")
	);
}

function pruneEntries(entries: Record<string, StoredEntry>, maxEntries: number): Record<string, StoredEntry> {
	const items = Object.entries(entries);
	if (items.length <= maxEntries) return entries;
	items.sort((left, right) => right[1].updatedAtMs - left[1].updatedAtMs);
	return Object.fromEntries(items.slice(0, maxEntries));
}

function writeCacheAtomic(cachePath: string, cache: StoredCache): void {
	try {
		mkdirSync(dirname(cachePath), { recursive: true });
		const tempPath = `${cachePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
		writeFileSync(tempPath, JSON.stringify(cache), "utf8");
		renameSync(tempPath, cachePath);
	} catch {
		return;
	}
}
