import { realpathSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { UsageError } from "./errors.ts";
import type { PathDefinition } from "./path.ts";
import { isRankedPathName, mismatchedRanks, missingRankedPaths } from "./ranked-paths.ts";

/** What one run of a path may spend on all its samples; a 106 MB session takes minutes. */
export const RUN_LIMIT_MS = 600_000;
/** The only variables omo may inherit; everything else would let the caller's shell steer a sample. */
const INHERITED = new Set(["HOME", "LANG", "LC_ALL", "LOGNAME", "PATH", "SHELL", "TMPDIR", "USER"]);

export function isPathDefinition(value: unknown): value is PathDefinition {
	return (
		typeof value === "object" &&
		value !== null &&
		"id" in value &&
		typeof value.id === "string" &&
		"rank" in value &&
		typeof value.rank === "number" &&
		"ranked" in value &&
		isRankedPathName(value.ranked) &&
		"action" in value &&
		typeof value.action === "string" &&
		"run" in value &&
		typeof value.run === "function"
	);
}

export async function loadPaths(wanted: string): Promise<readonly PathDefinition[]> {
	const dir = join(import.meta.dir, "paths");
	const all: PathDefinition[] = [];
	for (const file of new Bun.Glob("*.ts").scanSync(dir)) {
		const loaded: { readonly path?: unknown } = await import(join(dir, file));
		if (!isPathDefinition(loaded.path)) throw new UsageError(`paths/${file} does not export a PathDefinition as "path"`);
		all.push(loaded.path);
	}
	all.sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
	if (wanted === "all") {
		const missing = missingRankedPaths(all);
		if (missing.length > 0) throw new UsageError(`no driver for the ranked path ${missing.join(", ")}`);
		const wrong = mismatchedRanks(all);
		if (wrong.length > 0) throw new UsageError(`wrong rank: ${wrong.join("; ")}`);
	}
	if (wanted === "all") return all;
	const ids = wanted.split(",");
	const unknown = ids.filter((id) => !all.some((path) => path.id === id));
	if (unknown.length > 0) {
		throw new UsageError(`unknown path ${unknown.join(", ")}; known: ${all.map((path) => path.id).join(", ")}`);
	}
	return all.filter((path) => ids.includes(path.id));
}

/** Runs a command and returns its trimmed stdout, or null when it failed. */
export function outputOf(command: readonly string[]): string | null {
	const result = Bun.spawnSync([...command]);
	return result.success ? result.stdout.toString().trim() : null;
}

export const commitOf = (root: string): string | null => outputOf(["git", "-C", root, "rev-parse", "HEAD"]);

export async function engineOf(omoRoot: string): Promise<string | null> {
	const manifest = Bun.file(join(omoRoot, "node_modules/@code-yeongyu/senpi/package.json"));
	if (!(await manifest.exists())) return null;
	const parsed: { readonly version?: unknown } = await manifest.json();
	return typeof parsed.version === "string" ? parsed.version : null;
}

export function isolateEnvironment(): void {
	for (const name of Object.keys(process.env)) if (!INHERITED.has(name)) delete process.env[name];
	// omo picks the first bun on PATH, so the version in the report is the one that ran.
	process.env.PATH = [dirname(realpathSync(process.execPath)), process.env.PATH].join(delimiter);
}
