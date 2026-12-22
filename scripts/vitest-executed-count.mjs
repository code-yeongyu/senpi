#!/usr/bin/env node
// Requires one test file of a vitest JSON report to have run exactly the expected number of tests, all of them passed.
// vitest exits 0 when a platform guard skips every test, so a run's exit code does not show that anything was proven.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
	options: { report: { type: "string" }, file: { type: "string" }, expect: { type: "string" } },
});

function problem({ report, file, expect }) {
	if (!report || !file) return "usage: vitest-executed-count.mjs --report <json> --file <test file> --expect <n>";
	const expected = Number(expect);
	if (!Number.isInteger(expected) || expected < 1) return `--expect must be a positive integer, got ${expect}`;
	const wanted = `/${file}`;
	const matches = JSON.parse(readFileSync(report, "utf8")).testResults.filter(({ name }) =>
		name.replaceAll("\\", "/").endsWith(wanted),
	);
	if (matches.length > 1) return `${matches.length} files in the report match ${file}`;
	const statuses = (matches[0]?.assertionResults ?? []).map(({ status }) => status);
	const count = (...names) => statuses.filter((status) => names.includes(status)).length;
	const [passed, failed] = [count("passed"), count("failed")];
	const label = basename(file).replace(/^\d+-|\.test\.\w+$/g, "");
	console.log(`${label}: ${passed} passed, ${statuses.length - passed - failed} skipped${failed ? `, ${failed} failed` : ""}`);
	if (passed + failed !== expected) return `${passed + failed} of ${expected} ran`;
	if (statuses.length !== expected) return `${statuses.length} results for ${expected} expected tests`;
	if (failed > 0) return `${failed} of ${expected} failed`;
	// An error outside a test, such as a throwing afterAll hook, fails the file while every test in it passed.
	if (matches[0].status !== "passed") return `the file finished as ${matches[0].status}`;
	return undefined;
}

const found = problem(values);
if (found) {
	console.error(`vitest executed count: ${found}`);
	process.exitCode = 1;
}
