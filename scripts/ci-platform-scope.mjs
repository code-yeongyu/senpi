#!/usr/bin/env node

// Decides whether a CI run needs the full macOS/Windows job set (senpi#3957, senpi#6834), and verifies the
// `Check and test` fan-in against that decision.
//
// Hosted macOS and Windows runners have little concurrency, and release runs queue behind pull requests for them, so
// the default PR classification is Linux only. CI expands it for a change to a workflow, a scope script, a lockfile or
// an install input (ci-prompt-eq-scope.mjs `full_ci`). Every other event (the push to main after the merge, a manual
// dispatch, a release calling the workflow) always runs the full set, and auto-revert.yml reverts the culprit merge when
// that main run is red (senpi#7969).

import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Jobs that run only on a macOS or Windows runner. Each is skipped when the run is not full, so the
// fan-in accepts `skipped` for exactly these jobs and only then.
export const PLATFORM_JOBS = [
	"macos-combined",
	"windows-combined",
	"windows-combined-build",
	"socket-secret-native-windows",
	"python-kernel-windows",
];

// Heavy Linux jobs a pull request skips (ci.yml platform-scope `heavy`, senpi#7904): the whole suite is the lane's own run
// before merge plus the main push run after it. test-coding-agent and test-workspaces skip with their build, which a
// pull request that changes packages/coding-agent or a package it loads runs all the same (CODING_AGENT_JOBS).
const CODING_AGENT_JOBS = ["build-coding-agent", "test-coding-agent", "test-workspaces"];
export const HEAVY_JOBS = ["codemode-tests", ...CODING_AGENT_JOBS, "fused-equivalence"];

// Runs the installed bundled shell on Windows x64 and arm64. A pull request that reaches the shell runs it on a light run
// too (senpi#9103).
export const BUNDLED_SHELL_JOB = "bundled-shell-windows";

const PULL_REQUEST_EVENTS = new Set(["pull_request", "pull_request_target", "merge_group"]);

/**
 * @param {{ event: string }} input
 * @returns {{ full: boolean, reason: string }}
 */
export function classify({ event }) {
	if (!PULL_REQUEST_EVENTS.has(event)) return { full: true, reason: `event ${event} always runs the full set` };
	return { full: false, reason: `${event} runs Linux only` };
}

/**
 * @param {Record<string, { result: string }>} needs  the fan-in job's `needs` context
 * @param {string} full  platform-scope's `full` output; anything but "false" counts as a full run
 * @param {string} [heavy]  platform-scope's `heavy` output; anything but "false" requires the heavy Linux jobs
 * @param {string} [eqCases]  prompt-eq-scope's `cases` output (ci-prompt-eq-scope.mjs); any selected case requires the
 *   fused-equivalence run on a light run too (senpi#8311)
 * @param {string} [codingAgent]  prompt-eq-scope's `coding_agent` output; "true" requires the coding-agent shards and
 *   the workspace tests on a light run too (senpi#9070)
 * @param {string} [bundledShell]  prompt-eq-scope's `bundled_shell` output; anything but "false" requires the bundled
 *   shell proof on a light run too (senpi#9103)
 * @returns {string[]} one error per job that blocks the gate
 */
export function verifyNeeds(needs, full, heavy = "true", eqCases = "", codingAgent = "false", bundledShell = "true") {
	// An unknown job is required. Only an explicit scope exclusion permits a skip.
	const excluded = new Set(full === "false" ? PLATFORM_JOBS : []);
	if (full === "false" && bundledShell === "false") excluded.add(BUNDLED_SHELL_JOB);
	if (heavy === "false") {
		excluded.add("codemode-tests");
		if (eqCases === "") excluded.add("fused-equivalence");
		if (codingAgent === "false") for (const name of CODING_AGENT_JOBS) excluded.add(name);
	}
	return Object.entries(needs)
		.filter(([name, { result }]) => result !== "success" && !(result === "skipped" && excluded.has(name)))
		.map(([name, { result }]) => `${name} finished with result '${result}'`);
}

function argument(argv, name) {
	const index = argv.indexOf(`--${name}`);
	if (index === -1 || index + 1 >= argv.length) throw new Error(`missing --${name}`);
	return argv[index + 1];
}

function main(argv) {
	const [command, ...rest] = argv;
	if (command === "classify") {
		const decision = classify({ event: argument(rest, "event") });
		console.log(`full=${decision.full} (${decision.reason})`);
		if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `full=${decision.full}\n`);
		return 0;
	}
	if (command === "verify") {
		const needs = JSON.parse(process.env.NEEDS_JSON ?? "");
		const full = argument(rest, "full");
		const heavy = rest.includes("--heavy") ? argument(rest, "heavy") : "true";
		const eqCases = rest.includes("--eq-cases") ? argument(rest, "eq-cases") : "";
		for (const [name, { result }] of Object.entries(needs)) console.log(`${name}: ${result}`);
		const codingAgent = rest.includes("--coding-agent") ? argument(rest, "coding-agent") : "false";
		const bundledShell = rest.includes("--bundled-shell") ? argument(rest, "bundled-shell") : "true";
		const errors = verifyNeeds(needs, full, heavy, eqCases, codingAgent, bundledShell);
		for (const error of errors) console.log(`::error::a required CI job ${error}`);
		return errors.length === 0 ? 0 : 1;
	}
	throw new Error(`unknown command: ${command}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	process.exitCode = main(process.argv.slice(2));
}
