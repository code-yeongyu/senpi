import { existsSync, realpathSync } from "node:fs";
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

export interface ProgramVersion {
	readonly version: string;
	readonly engine: string;
}

const PRINTED_VERSION = /^omo (\d+\.\d+\.\d+\S*) \(engine: senpi ([^;)\s]+)(?:; scheme \S+)?\)$/;

/** What the program the launcher really runs prints for `--version`, not the package a checkout says it uses. */
export function programVersionOf(omoRoot: string): ProgramVersion {
	const launcher = join(omoRoot, "packages/omo-native/bin/omo.js");
	if (!existsSync(launcher)) throw new UsageError(`no omo launcher at ${launcher}`);
	const result = Bun.spawnSync(["/bin/sh", launcher, "--version"], { stdout: "pipe", stderr: "pipe" });
	const output = result.stdout.toString().trim();
	if (result.exitCode !== 0) {
		const reason = result.stderr.toString().trim();
		throw new UsageError(`the omo program at ${launcher} did not print its version${reason === "" ? "" : `: ${reason}`}`);
	}
	const printed = PRINTED_VERSION.exec(output);
	if (printed === null || printed[1] === undefined || printed[2] === undefined) {
		throw new UsageError(`the omo program at ${launcher} printed an unreadable version: ${JSON.stringify(output)}`);
	}
	return { version: printed[1], engine: printed[2] };
}

/** The engine the running program prints, refusing when it is not the one installed in the checkout. */
export async function engineOf(omoRoot: string): Promise<string> {
	const { engine } = programVersionOf(omoRoot);
	const manifestPath = join(omoRoot, "node_modules/@code-yeongyu/senpi/package.json");
	const manifest = Bun.file(manifestPath);
	if (!(await manifest.exists())) return engine;
	const parsed: unknown = await manifest.json();
	const expected =
		typeof parsed === "object" && parsed !== null && "version" in parsed && typeof parsed.version === "string"
			? parsed.version
			: null;
	if (expected === null) throw new UsageError(`the installed engine manifest at ${manifestPath} has no version`);
	if (expected !== engine) {
		throw new UsageError(
			`expected engine ${expected} in node_modules/@code-yeongyu/senpi, but the omo program printed engine ${engine}`,
		);
	}
	return engine;
}

export function isolateEnvironment(): void {
	for (const name of Object.keys(process.env)) if (!INHERITED.has(name)) delete process.env[name];
	// omo picks the first bun on PATH, so the version in the report is the one that ran.
	process.env.PATH = [dirname(realpathSync(process.execPath)), process.env.PATH].join(delimiter);
}
