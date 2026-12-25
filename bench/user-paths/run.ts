// Measures what single user actions cost in omo, on a real terminal against a local fake model. Linux only.
//
// bun bench/user-paths/run.ts --omo <root> --paths <ids|all> --runs <n> --out <file.json> [--seed <n>] [--sides ABBA] [--counts]
//
// <root> is an omo checkout with its native payload staged (bun run build:omo-native).
// With --sides every counted run takes the next side of the pattern (A/B interleaved, e.g. ABBA ABBA);
// --seed runs warm up before the counted runs and their samples are not in the report.
// Exit code: 0 all samples succeeded, 1 a sample failed, 2 the command line is wrong or the driver itself broke.
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { cpus, loadavg, release } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { installCleanupHooks, repoRoot } from "../../.agents/skills/senpi-qa/scripts/lib/common.mjs";
import { errorText, UsageError } from "./errors.ts";
import type { PathDefinition } from "./path.ts";
import { sideOfRun } from "./repeatability.ts";
import { describe, type PathReport, type Report, reportPath, SCHEMA_VERSION } from "./report.ts";
import { type BenchTarget, BenchSession } from "./session.ts";
import type { Mode } from "./terminal.ts";

/** What one run of a path may spend on all its samples. */
const RUN_LIMIT_MS = 60_000;
/** The only variables omo may inherit; everything else would let the caller's shell steer a sample. */
const INHERITED = new Set(["HOME", "LANG", "LC_ALL", "LOGNAME", "PATH", "SHELL", "TMPDIR", "USER"]);

interface Options {
	readonly omoRoot: string;
	readonly paths: string;
	readonly runs: number;
	readonly seed: number;
	/** The side order of the counted runs, repeating; undefined when there are no sides. */
	readonly sides: string | undefined;
	readonly out: string;
	readonly mode: Mode;
}

function readOptions(args: readonly string[]): Options {
	const { values } = parseArgs({
		args: [...args],
		options: {
			omo: { type: "string" },
			paths: { type: "string", default: "all" },
			runs: { type: "string", default: "5" },
			seed: { type: "string", default: "0" },
			sides: { type: "string" },
			out: { type: "string" },
			counts: { type: "boolean", default: false },
		},
	});
	const runs = Number(values.runs);
	const seed = Number(values.seed);
	if (values.omo === undefined || values.out === undefined) throw new UsageError("--omo and --out are required");
	if (!Number.isInteger(runs) || runs < 1) throw new UsageError("--runs must be a whole number above 0");
	if (!Number.isInteger(seed) || seed < 0) throw new UsageError("--seed must be a whole number of 0 or more");
	let sides: string | undefined;
	if (values.sides !== undefined) {
		if (!/^[A-Z]+$/.test(values.sides)) throw new UsageError("--sides must be side letters, for example ABBA");
		if (new Set(values.sides).size < 2) throw new UsageError("--sides needs at least two different sides");
		sides = values.sides;
	}
	if (values.counts && Bun.which("strace") === null) throw new UsageError("--counts needs strace on PATH");
	const mode = values.counts ? "counts" : "timing";
	return { omoRoot: resolve(values.omo), paths: values.paths, runs, seed, sides, out: resolve(values.out), mode };
}

function isPathDefinition(value: unknown): value is PathDefinition {
	return (
		typeof value === "object" &&
		value !== null &&
		"id" in value &&
		typeof value.id === "string" &&
		"rank" in value &&
		typeof value.rank === "number" &&
		"action" in value &&
		typeof value.action === "string" &&
		"run" in value &&
		typeof value.run === "function"
	);
}

async function loadPaths(wanted: string): Promise<readonly PathDefinition[]> {
	const dir = join(import.meta.dir, "paths");
	const all: PathDefinition[] = [];
	for (const file of new Bun.Glob("*.ts").scanSync(dir)) {
		const loaded: { readonly path?: unknown } = await import(join(dir, file));
		if (!isPathDefinition(loaded.path))
			throw new UsageError(`paths/${file} does not export a PathDefinition as "path"`);
		all.push(loaded.path);
	}
	all.sort((a, b) => a.rank - b.rank);
	if (wanted === "all") return all;
	const ids = wanted.split(",");
	const unknown = ids.filter((id) => !all.some((path) => path.id === id));
	if (unknown.length > 0) {
		throw new UsageError(`unknown path ${unknown.join(", ")}; known: ${all.map((path) => path.id).join(", ")}`);
	}
	return all.filter((path) => ids.includes(path.id));
}

function outputOf(command: readonly string[]): string | null {
	const result = Bun.spawnSync([...command]);
	return result.success ? result.stdout.toString().trim() : null;
}

const commitOf = (root: string): string | null => outputOf(["git", "-C", root, "rev-parse", "HEAD"]);

async function engineOf(omoRoot: string): Promise<string | null> {
	const manifest = Bun.file(join(omoRoot, "node_modules/@code-yeongyu/senpi/package.json"));
	if (!(await manifest.exists())) return null;
	const parsed: { readonly version?: unknown } = await manifest.json();
	return typeof parsed.version === "string" ? parsed.version : null;
}

async function measurePath(
	path: PathDefinition,
	target: BenchTarget,
	runs: number,
	seed: number,
	sides: string | undefined,
): Promise<PathReport> {
	const session = new BenchSession(target);
	// Seed runs are numbered 0 and below, so the counted runs are 1..runs and can be told apart in the rows.
	for (let run = 1 - seed; run <= runs; run++) {
		session.startRun(run, RUN_LIMIT_MS, sideOfRun(sides, run));
		await path.run(session);
	}
	return reportPath(
		path,
		session.rows.filter((row) => row.run >= 1),
	);
}

function isolateEnvironment(): void {
	for (const name of Object.keys(process.env)) if (!INHERITED.has(name)) delete process.env[name];
	// omo picks the first bun on PATH, so the version in the report is the one that ran.
	process.env.PATH = [dirname(realpathSync(process.execPath)), process.env.PATH].join(delimiter);
}

async function main(): Promise<number> {
	const options = readOptions(process.argv.slice(2));
	const launcher = join(options.omoRoot, "packages/omo-native/bin/omo.js");
	if (!existsSync(launcher)) throw new UsageError(`no omo launcher at ${launcher}`);
	const paths = await loadPaths(options.paths);
	mkdirSync(dirname(options.out), { recursive: true });
	isolateEnvironment();
	installCleanupHooks();

	const startedAt = new Date().toISOString();
	const before = loadavg();
	const reports: PathReport[] = [];
	for (const path of paths) {
		const report = await measurePath(
			path,
			{ omoRoot: options.omoRoot, launcher, mode: options.mode },
			options.runs,
			options.seed,
			options.sides,
		);
		for (const line of describe(report)) console.log(line);
		reports.push(report);
	}
	const report: Report = {
		schemaVersion: SCHEMA_VERSION,
		mode: options.mode,
		startedAt,
		runs: options.runs,
		seed: options.seed,
		sides: options.sides ?? null,
		commits: { senpi: commitOf(repoRoot()), omo: commitOf(options.omoRoot) },
		omoEngine: await engineOf(options.omoRoot),
		runtimes: { bun: Bun.version, node: outputOf(["node", "--version"]) },
		machine: { cpuCount: cpus().length, cpu: cpus()[0]?.model ?? null, kernel: release() },
		load: { before, after: loadavg() },
		paths: reports,
	};
	await Bun.write(options.out, `${JSON.stringify(report, null, "\t")}\n`);
	return reports.some(({ samples }) => samples.length === 0 || samples.some((row) => !row.ok)) ? 1 : 0;
}

try {
	process.exitCode = await main();
} catch (error) {
	console.error(errorText(error));
	process.exitCode = 2;
}
