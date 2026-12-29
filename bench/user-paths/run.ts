// Measures what single user actions cost in omo, on a real terminal against a local fake model. Linux only.
//
// One command for one build (all paths, 10 counted runs after one seed):
//   bun bench/user-paths/run.ts --omo <root> --senpi <senpi-root> --out <run.json> --table <table.md>
//
// <root> is an omo checkout with its native payload staged (bun run build:omo-native). --senpi names the senpi
// checkout whose engine is installed in that omo root (default: this checkout). Options: --paths <ids|all>,
// --runs <n>, --seed <n>, --sides ABBA (same build on sides A and B, interleaved), --counts (strace file/module counts).
// Exit code: 0 all samples succeeded, 1 a sample failed, 2 the command line is wrong or the driver itself broke.
import { existsSync, mkdirSync } from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { installCleanupHooks, repoRoot } from "../../.agents/skills/senpi-qa/scripts/lib/common.mjs";
import { commitOf, engineOf, isolateEnvironment, loadPaths, outputOf, RUN_LIMIT_MS } from "./cli-support.ts";
import { exitCodeOf, incompleteRows } from "./completeness.ts";
import { errorText, UsageError } from "./errors.ts";
import { currentHost } from "./host.ts";
import type { PathDefinition } from "./path.ts";
import { sideOfRun } from "./repeatability.ts";
import { describe, type PathReport, type Report, reportPath, SCHEMA_VERSION } from "./report.ts";
import { type BenchTarget, BenchSession } from "./session.ts";
import { parseRun, renderTable } from "./table.ts";
import type { Mode } from "./terminal.ts";

interface Options {
	readonly omoRoot: string;
	readonly senpiRoot: string;
	readonly paths: string;
	readonly runs: number;
	readonly seed: number;
	/** The side order of the counted runs, repeating; undefined when there are no sides. */
	readonly sides: string | undefined;
	readonly out: string;
	readonly table: string | undefined;
	readonly mode: Mode;
}

function readOptions(args: readonly string[]): Options {
	const { values } = parseArgs({
		args: [...args],
		options: {
			omo: { type: "string" },
			senpi: { type: "string" },
			paths: { type: "string", default: "all" },
			runs: { type: "string", default: "10" },
			seed: { type: "string", default: "1" },
			sides: { type: "string" },
			out: { type: "string" },
			table: { type: "string" },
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
	return {
		omoRoot: resolve(values.omo),
		senpiRoot: resolve(values.senpi ?? repoRoot()),
		paths: values.paths,
		runs,
		seed,
		sides,
		out: resolve(values.out),
		table: values.table === undefined ? undefined : resolve(values.table),
		mode,
	};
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

async function main(): Promise<number> {
	const options = readOptions(process.argv.slice(2));
	const launcher = join(options.omoRoot, "packages/omo-native/bin/omo.js");
	if (!existsSync(launcher)) throw new UsageError(`no omo launcher at ${launcher}`);
	const paths = await loadPaths(options.paths);
	mkdirSync(resolve(options.out, ".."), { recursive: true });
	if (options.table !== undefined) mkdirSync(resolve(options.table, ".."), { recursive: true });
	isolateEnvironment();
	installCleanupHooks();
	const omoEngine = await engineOf(options.omoRoot);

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
		commits: { senpi: commitOf(options.senpiRoot), omo: commitOf(options.omoRoot) },
		omoEngine,
		runtimes: { bun: Bun.version, node: outputOf(["node", "--version"]) },
		host: currentHost(),
		load: { before, after: loadavg() },
		paths: reports,
	};
	const text = `${JSON.stringify(report, null, "\t")}\n`;
	await Bun.write(options.out, text);
	if (options.table !== undefined) await Bun.write(options.table, renderTable([parseRun(text, options.out)]));
	for (const line of incompleteRows(reports, options.mode)) console.log(`INCOMPLETE ${line}`);
	return exitCodeOf(reports, options.mode);
}

try {
	process.exitCode = await main();
} catch (error) {
	console.error(errorText(error));
	process.exitCode = 2;
}
