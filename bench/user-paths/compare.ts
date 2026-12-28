// Compares two builds in alternating pairs, one command:
//   bun bench/user-paths/compare.ts --a <omoRootA> --b <omoRootB> --senpi-a <rootA> --senpi-b <rootB> \
//     --out <compare.json> --table <compare.md> [--paths <ids|all>] [--pairs 10] [--seed 1] [--counts]
//
// Pair 1 runs A then B, pair 2 runs B then A (ABBA...), so both builds see the same box at the same time. Each pair
// counts one sample of every variant of every path on each side after one seed run per side.
// Exit code: 0 all samples succeeded, 1 a sample failed, 2 the command line is wrong or the driver itself broke.
import { existsSync, mkdirSync } from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { installCleanupHooks, repoRoot } from "../../.agents/skills/senpi-qa/scripts/lib/common.mjs";
import { commitOf, engineOf, isolateEnvironment, loadPaths, outputOf, RUN_LIMIT_MS } from "./cli-support.ts";
import { exitCodeOf, incompleteRows } from "./completeness.ts";
import { comparePath, type ComparePath, type CompareReport, failedSamples, summarizeCompare, timeVerdict } from "./compare-report.ts";
import { renderCompareTable } from "./compare-table.ts";
import { errorText, UsageError } from "./errors.ts";
import { currentHost } from "./host.ts";
import { pairSteps, type Side } from "./pairing.ts";
import type { PathDefinition } from "./path.ts";
import { SCHEMA_VERSION } from "./report.ts";
import { type BenchTarget, BenchSession } from "./session.ts";
import type { Mode } from "./terminal.ts";

interface Options {
	readonly a: string;
	readonly b: string;
	readonly senpiA: string;
	readonly senpiB: string;
	readonly paths: string;
	readonly pairs: number;
	readonly seed: number;
	readonly out: string;
	readonly table: string | undefined;
	readonly mode: Mode;
}

function readOptions(args: readonly string[]): Options {
	const { values } = parseArgs({
		args: [...args],
		options: {
			a: { type: "string" },
			b: { type: "string" },
			"senpi-a": { type: "string" },
			"senpi-b": { type: "string" },
			paths: { type: "string", default: "all" },
			pairs: { type: "string", default: "10" },
			seed: { type: "string", default: "1" },
			out: { type: "string" },
			table: { type: "string" },
			counts: { type: "boolean", default: false },
		},
	});
	if (values.a === undefined || values.b === undefined || values.out === undefined) {
		throw new UsageError("--a, --b and --out are required");
	}
	const pairs = Number(values.pairs);
	const seed = Number(values.seed);
	if (!Number.isInteger(pairs) || pairs < 1) throw new UsageError("--pairs must be a whole number above 0");
	if (!Number.isInteger(seed) || seed < 0) throw new UsageError("--seed must be a whole number of 0 or more");
	if (values.counts && Bun.which("strace") === null) throw new UsageError("--counts needs strace on PATH");
	const repo = repoRoot();
	return {
		a: resolve(values.a),
		b: resolve(values.b),
		senpiA: resolve(values["senpi-a"] ?? repo),
		senpiB: resolve(values["senpi-b"] ?? repo),
		paths: values.paths,
		pairs,
		seed,
		out: resolve(values.out),
		table: values.table === undefined ? undefined : resolve(values.table),
		mode: values.counts ? "counts" : "timing",
	};
}

function targetOf(omoRoot: string, mode: Mode): BenchTarget {
	const launcher = join(omoRoot, "packages/omo-native/bin/omo.js");
	if (!existsSync(launcher)) throw new UsageError(`no omo launcher at ${launcher}`);
	return { omoRoot, launcher, mode };
}

async function compareOnePath(
	path: PathDefinition,
	targetA: BenchTarget,
	targetB: BenchTarget,
	pairs: number,
	seed: number,
): Promise<ComparePath> {
	const sessions: Readonly<Record<Side, BenchSession>> = { A: new BenchSession(targetA), B: new BenchSession(targetB) };
	for (let warm = 1 - seed; warm <= 0; warm++) {
		for (const side of ["A", "B"] as const) {
			sessions[side].startRun(warm, RUN_LIMIT_MS, undefined);
			await path.run(sessions[side]);
		}
	}
	for (const step of pairSteps(pairs)) {
		for (const side of step.order) {
			sessions[side].startRun(step.pair, RUN_LIMIT_MS, side);
			await path.run(sessions[side]);
		}
	}
	const report = comparePath(
		path,
		sessions.A.rows.filter((row) => row.run >= 1),
		sessions.B.rows.filter((row) => row.run >= 1),
	);
	for (const [variant, own] of Object.entries(report.variants)) {
		const verdicts = Object.values(own.comparisons)
			.map((comparison) => `${comparison.metric}: ${timeVerdict(comparison)}`)
			.join(", ");
		console.log(`${path.id} / ${variant}: ${own.samples} samples, ${own.failures} failed${verdicts === "" ? "" : ` (${verdicts})`}`);
	}
	for (const line of failedSamples([report])) console.log(`  FAILED ${line}`);
	return report;
}

async function main(): Promise<number> {
	const options = readOptions(process.argv.slice(2));
	const paths = await loadPaths(options.paths);
	mkdirSync(resolve(options.out, ".."), { recursive: true });
	if (options.table !== undefined) mkdirSync(resolve(options.table, ".."), { recursive: true });
	isolateEnvironment();
	installCleanupHooks();

	const startedAt = new Date().toISOString();
	const before = loadavg();
	const targetA = targetOf(options.a, options.mode);
	const targetB = targetOf(options.b, options.mode);
	const engineA = await engineOf(options.a);
	const engineB = await engineOf(options.b);
	const compared: ComparePath[] = [];
	for (const path of paths) compared.push(await compareOnePath(path, targetA, targetB, options.pairs, options.seed));
	const report: CompareReport = {
		schemaVersion: SCHEMA_VERSION,
		kind: "compare",
		mode: options.mode,
		startedAt,
		pairs: options.pairs,
		seed: options.seed,
		host: currentHost(),
		builds: {
			a: {
				label: "A",
				commits: { senpi: commitOf(options.senpiA), omo: commitOf(options.a) },
				omoEngine: engineA,
			},
			b: {
				label: "B",
				commits: { senpi: commitOf(options.senpiB), omo: commitOf(options.b) },
				omoEngine: engineB,
			},
		},
		runtimes: { bun: Bun.version, node: outputOf(["node", "--version"]) },
		load: { before, after: loadavg() },
		paths: compared,
		summary: summarizeCompare(compared),
	};
	await Bun.write(options.out, `${JSON.stringify(report, null, "\t")}\n`);
	if (options.table !== undefined) await Bun.write(options.table, renderCompareTable(report));
	for (const line of failedSamples(compared)) console.log(`FAILED ${line}`);
	for (const line of incompleteRows(compared, options.mode)) console.log(`INCOMPLETE ${line}`);
	return exitCodeOf(compared, options.mode);
}

try {
	process.exitCode = await main();
} catch (error) {
	console.error(errorText(error));
	process.exitCode = 2;
}
