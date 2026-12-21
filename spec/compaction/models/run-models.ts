#!/usr/bin/env bun
/**
 * Runs every case in mutants.json with tla-ts and writes one log per case plus RESULTS.md.
 *
 *   bun run-models.ts [evidence-dir]
 *
 * Baseline cases must pass. Mutants and witnesses must fail with the named property. Exit status is
 * non-zero when any case disagrees with its expectation.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const here = import.meta.dir;
const TLA_VERSION = "0.0.24";
const MODEL_FILES = ["chunk-log.tla.ts", "compaction-lifecycle.tla.ts"];
const CHUNK_CORE_SOURCE = resolve(here, "../../../packages/coding-agent/src/core/compaction/chunks/chunk-core.ts");
const PARALLEL = 12;

interface Patch {
	file: string;
	find: string;
	replace: string;
}
interface Case {
	name: string;
	entry: string;
	profile?: string;
	bug?: string;
	claim?: string;
	patches?: Patch[];
	append?: string;
	expect?: { exit: number; property: string };
}
interface Outcome {
	name: string;
	kind: "baseline" | "witness" | "mutant";
	expected: string;
	observed: string;
	states: string;
	seconds: number;
	agrees: boolean;
}

const evidenceDir = resolve(process.argv[2] ?? join(here, "..", "evidence"));
const spec = JSON.parse(readFileSync(join(here, "mutants.json"), "utf8")) as {
	baseline: Case[];
	witnesses: Case[];
	mutants: Case[];
};

const replaceOnce = (text: string, find: string, replace: string, label: string): string => {
	const count = text.split(find).length - 1;
	if (count !== 1) throw new Error(`${label}: expected exactly one match, found ${count}`);
	return text.replace(find, () => replace);
};

const prepare = (testCase: Case): string => {
	const dir = mkdtempSync(join(tmpdir(), "compaction-model-"));
	cpSync(CHUNK_CORE_SOURCE, join(dir, "chunk-core.ts"));
	for (const file of MODEL_FILES) cpSync(join(here, file), join(dir, file));
	const edit = (file: string, change: (text: string) => string) =>
		writeFileSync(join(dir, file), change(readFileSync(join(dir, file), "utf8")));
	if (testCase.profile !== undefined) {
		const profile = testCase.profile;
		edit(testCase.entry, (text) =>
			replaceOnce(text, "PROFILES.scaled;", `PROFILES.${profile};`, `${testCase.name} profile`),
		);
	}
	for (const patch of testCase.patches ?? []) {
		edit(patch.file, (text) => replaceOnce(text, patch.find, patch.replace, `${testCase.name} ${patch.file}`));
	}
	const appended = testCase.append;
	if (appended !== undefined) edit(testCase.entry, (text) => `${text}\n${appended}`);
	return dir;
};

const violated = (output: string): string | undefined =>
	output.match(/(?:Invariant|Action property|Temporal property) (\w+) (?:is|was) violated/)?.[1];

const run = async (testCase: Case, kind: Outcome["kind"]): Promise<Outcome> => {
	const dir = prepare(testCase);
	const started = Date.now();
	const child = Bun.spawn(["bunx", `tla@${TLA_VERSION}`, testCase.entry, "-noTE", "-workers", "1"], {
		cwd: dir,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const seconds = Math.round((Date.now() - started) / 1000);
	const output = `${stdout}${stderr}`.split(dir).join(".").replace(/ \[pid: \d+\]/g, "");
	rmSync(dir, { recursive: true, force: true });

	const property = violated(output);
	const passed = exit === 0 && output.includes("Model checking completed. No error has been found.");
	const expectation = testCase.expect;
	const agrees =
		expectation === undefined
			? passed
			: exit === expectation.exit && property !== undefined && new RegExp(`^(?:${expectation.property})$`).test(property);
	const header = [
		`case: ${testCase.name} (${kind})`,
		`command: bunx tla@${TLA_VERSION} ${testCase.entry} -noTE -workers 1`,
		testCase.profile === undefined ? undefined : `profile: ${testCase.profile}`,
		testCase.bug === undefined ? undefined : `seeded bug: ${testCase.bug}`,
		testCase.claim === undefined ? undefined : `claim: ${testCase.claim}`,
		`exit status: ${exit}`,
		`agrees with expectation: ${agrees}`,
		"",
	].filter((line) => line !== undefined);
	writeFileSync(join(evidenceDir, `${testCase.name}.txt`), `${header.join("\n")}\n${output}`);

	return {
		name: testCase.name,
		kind,
		expected: expectation === undefined ? "pass (exit 0)" : `${expectation.property} fails (exit ${expectation.exit})`,
		observed: passed ? "pass (exit 0)" : `${property ?? "no property named"} fails (exit ${exit})`,
		states: output.match(/(\d[\d,]*) distinct states found/g)?.at(-1)?.replace(" found", "") ?? "n/a",
		seconds,
		agrees,
	};
};

mkdirSync(evidenceDir, { recursive: true });
const queue: [Case, Outcome["kind"]][] = [
	...spec.baseline.map((testCase): [Case, Outcome["kind"]] => [testCase, "baseline"]),
	...spec.witnesses.map((testCase): [Case, Outcome["kind"]] => [testCase, "witness"]),
	...spec.mutants.map((testCase): [Case, Outcome["kind"]] => [testCase, "mutant"]),
];
const outcomes: Outcome[] = new Array(queue.length);
let next = 0;
const worker = async (): Promise<void> => {
	while (next < queue.length) {
		const index = next++;
		const [testCase, kind] = queue[index] as [Case, Outcome["kind"]];
		outcomes[index] = await run(testCase, kind);
		console.log(`${outcomes[index].agrees ? "ok  " : "FAIL"} ${outcomes[index].name}: ${outcomes[index].observed}`);
	}
};
await Promise.all(Array.from({ length: PARALLEL }, worker));

const row = (outcome: Outcome): string =>
	`| ${outcome.name} | ${outcome.kind} | ${outcome.expected} | ${outcome.observed} | ${outcome.states} | ${outcome.seconds}s | ${outcome.agrees ? "yes" : "NO"} |`;
const disagreeing = outcomes.filter((outcome) => !outcome.agrees);
writeFileSync(
	join(evidenceDir, "RESULTS.md"),
	[
		"# tla-ts model run results",
		"",
		`Checker: tla ${TLA_VERSION} (npm package \`tla\`), single worker, \`-noTE\`. Generated by \`models/run-models.ts\`.`,
		"",
		`${outcomes.length} cases, ${outcomes.length - disagreeing.length} agree with their expectation.`,
		"",
		"| Case | Kind | Expected | Observed | States | Time | Agrees |",
		"|---|---|---|---|---|---|---|",
		...outcomes.map(row),
		"",
	].join("\n"),
);
writeFileSync(join(evidenceDir, "results.json"), `${JSON.stringify(outcomes, null, 2)}\n`);
process.exit(disagreeing.length === 0 ? 0 : 1);
