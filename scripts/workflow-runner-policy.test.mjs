#!/usr/bin/env node

// Runner policy for every workflow (senpi#7894). This repository is public, so:
// - compute (builds, tests, packaging, checks) runs on InstaBox for this repository's own push, dispatch, schedule,
//   workflow_run and same-repository pull request runs, and on GitHub-hosted runners for a fork pull request;
// - the release path (publish-npm.yml, build-binaries.yml, native-prebuilds.yml) runs its Linux jobs on GitHub-hosted
//   Ubuntu, which is free for a public repository, so a release never waits for InstaBox;
// - the main CI (ci.yml, ci-checkpoint.yml, changelog-gate.yml, review-evidence.yml) runs its Linux jobs there too;
// - a fork pull request, an issue or an issue comment never reaches a non-hosted runner;
// - a job that holds a credential that matters (npm publish/dist-tag credentials, npm OIDC, artifact bucket keys,
//   model auth, the repository push token) runs on a GitHub-hosted runner and does no install, build or test;
// - any other GitHub-hosted job in a trusted run is listed below with the reason it cannot move;
// - every macOS and Windows job follows the runner switch (senpi#3457): the repository variable SENPI_MACOS_RUNNER /
//   SENPI_WINDOWS_RUNNER (or the run's dispatch input) moves it to the pool it names for a trusted run, and a fork pull
//   request keeps it GitHub-hosted whatever the variable holds.
// A new GitHub-hosted label, a key job on InstaBox, a key job that grows a build step or a macOS/Windows job that
// ignores the switch fails this test.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { PLATFORM_SWITCHES, REPOSITORY, RUNNER_CONTEXTS, runnerFor } from "./workflow-text.test-support.mjs";

const workflowDir = new URL("../.github/workflows/", import.meta.url);
const files = readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file)).sort();
const workflows = Object.fromEntries(files.map((file) => [file, parse(readFileSync(new URL(file, workflowDir), "utf8"))]));
const nativeTargets = JSON.parse(readFileSync(new URL("./native-prebuild-targets.json", import.meta.url), "utf8"));

const HOSTED = /^(ubuntu|macos|windows)-[\w.-]+$/;
const SWITCH_LABELS = Object.values(PLATFORM_SWITCHES).flatMap(({ labels }) => labels);
const NON_HOSTED = (label) => /^instabox-(small|medium|large|macos)$/.test(label) || SWITCH_LABELS.includes(label);
// The variable states a run can see: none set (the default), and each switch set to each label it may hold.
const VARIABLE_STATES = [
	{},
	...Object.values(PLATFORM_SWITCHES).flatMap(({ variable, labels }) => labels.map((label) => ({ [variable]: label }))),
];

// Secrets whose holder must be a minimal GitHub-hosted job. GITHUB_TOKEN is per-run and scoped by `permissions:`;
// it is not listed.
const KEY_SECRETS = new Set([
	"NPM_TOKEN",
	"PI_ARTIFACTS_R2_ACCESS_KEY_ID",
	"PI_ARTIFACTS_R2_SECRET_ACCESS_KEY",
	"PI_AUTH_JSON",
	"PI_AUTH_UPDATE_TOKEN",
	"PI_GIST_TOKEN",
	"EARENDIL_ORG_READ_TOKEN",
	"UPSTREAM_AUTOMATION_TOKEN",
]);

// Steps a key job must not run: a key job downloads what a build job produced, checks it and uses the key.
const BUILD_STEP = /\b(npm (ci|install)\b|npm run (build|check|test)|bun install|bun run (build|check|test)|vitest|cargo (build|test)|napi build|npx tsx)/;

// GitHub-hosted jobs of trusted runs that stay hosted, `<file>#<job>` (or `#<job>@<label>` for one matrix row).
const RELEASE_PATH = "release path: GitHub-hosted, so a release never waits for InstaBox";
const MAIN_CI = "main CI: GitHub-hosted, free for a public repository, so a merge never waits for InstaBox";
const HOSTED_ALLOWED = {
	"changelog-gate.yml#changelog-gate": MAIN_CI,
	"ci-checkpoint.yml#checkpoint": MAIN_CI,
	"ci.yml#build-coding-agent": MAIN_CI,
	"ci.yml#check": MAIN_CI,
	"ci.yml#check-and-test": MAIN_CI,
	"ci.yml#codemode-gate": MAIN_CI,
	"ci.yml#codemode-tests": MAIN_CI,
	"ci.yml#fused-equivalence": MAIN_CI,
	"ci.yml#grep-native-contract": MAIN_CI,
	"ci.yml#platform-scope": MAIN_CI,
	"ci.yml#prompt-eq-scope": MAIN_CI,
	"ci.yml#test-coding-agent": MAIN_CI,
	"ci.yml#test-scripts": MAIN_CI,
	"ci.yml#test-workspaces": MAIN_CI,
	"ci.yml#webview-kernel@ubuntu-latest": MAIN_CI,
	"review-evidence.yml#review-evidence": MAIN_CI,
	"build-binaries.yml#build": RELEASE_PATH,
	"build-binaries.yml#finalize-release": RELEASE_PATH,
	"build-binaries.yml#publish-npm": RELEASE_PATH,
	"build-binaries.yml#smoke-test-binaries@ubuntu-latest": RELEASE_PATH,
	"build-binaries.yml#stage-github-release": RELEASE_PATH,
	"native-prebuilds.yml#build@ubuntu-latest": RELEASE_PATH,
	"native-prebuilds.yml#plan": RELEASE_PATH,
	"native-prebuilds.yml#ready": RELEASE_PATH,
	"native-prebuilds.yml#save": RELEASE_PATH,
	"publish-npm.yml#finalize-github-release": RELEASE_PATH,
	"publish-npm.yml#forced-rest": RELEASE_PATH,
	"publish-npm.yml#forced-shard": RELEASE_PATH,
	"publish-npm.yml#pack": RELEASE_PATH,
	"publish-npm.yml#preflight": RELEASE_PATH,
	"publish-npm.yml#require-version": RELEASE_PATH,
	"publish-npm.yml#shell-verify": RELEASE_PATH,
	"publish-npm.yml#stamp": RELEASE_PATH,
	"publish-npm.yml#verify-npm-readback": RELEASE_PATH,
	"ci.yml#windows-combined": "Windows: no InstaBox or E2B Windows runner; SENPI_WINDOWS_RUNNER can name a Blacksmith pool (senpi#3457)",
	"shell-conformance.yml#conformance": "Windows: native PTY and Git Bash require a Windows runner; trusted x64 jobs follow SENPI_WINDOWS_RUNNER (senpi#9097)",
	"ci.yml#windows-combined-build": "Windows: no InstaBox or E2B Windows runner; SENPI_WINDOWS_RUNNER can name a Blacksmith pool (senpi#3457)",
	"ci.yml#bundled-shell-windows@x64": "Windows: no InstaBox or E2B Windows runner; SENPI_WINDOWS_RUNNER can name a Blacksmith pool (senpi#3457)",
	"ci.yml#bundled-shell-windows@arm64": "Windows arm64: GitHub-hosted is the only arm64 Windows pool, and the job exists to execute the arm64 shell (senpi#9101)",
	"ci.yml#socket-secret-native-windows": "Windows: no InstaBox or E2B Windows runner; SENPI_WINDOWS_RUNNER can name a Blacksmith pool (senpi#3457)",
	"ci.yml#python-kernel-windows": "Windows: no InstaBox or E2B Windows runner; SENPI_WINDOWS_RUNNER can name a Blacksmith pool (senpi#3457)",
	"ci.yml#webview-kernel@windows-latest": "Windows: no InstaBox or E2B Windows runner; SENPI_WINDOWS_RUNNER can name a Blacksmith pool (senpi#3457)",
	"read-summary-binary-parity.yml#parity@windows-latest": "Windows: no InstaBox or E2B Windows runner; SENPI_WINDOWS_RUNNER can name a Blacksmith pool (senpi#3457)",
	"session-worker-compile.yml#relocated-worker@windows-latest": "Windows: no InstaBox or E2B Windows runner; SENPI_WINDOWS_RUNNER can name a Blacksmith pool (senpi#3457)",
	"build-binaries.yml#smoke-test-binaries@windows-latest": "Windows: no InstaBox or E2B Windows runner; SENPI_WINDOWS_RUNNER can name a Blacksmith pool (senpi#3457)",
	"native-prebuilds.yml#build@windows-latest": "Windows: no InstaBox or E2B Windows runner; SENPI_WINDOWS_RUNNER can name a Blacksmith pool (senpi#3457)",
	// macOS legs: hosted by default; SENPI_MACOS_RUNNER=instabox-macos moves them once InstaBox has Mac capacity (senpi#3457).
	"ci.yml#macos-combined": "macOS: hosted until SENPI_MACOS_RUNNER names another pool (senpi#3457)",
	"read-summary-binary-parity.yml#parity@macos-latest": "macOS: hosted until SENPI_MACOS_RUNNER names another pool (senpi#3457)",
	"session-worker-compile.yml#relocated-worker@macos-latest": "macOS: hosted until SENPI_MACOS_RUNNER names another pool (senpi#3457)",
	"build-binaries.yml#smoke-test-binaries@macos-latest": "macOS: hosted until SENPI_MACOS_RUNNER names another pool (senpi#3457)",
	"native-prebuilds.yml#build@macos-latest": "macOS: hosted until SENPI_MACOS_RUNNER names another pool (senpi#3457)",
	"pty-prebuild-refresh.yml#build": "macOS: hosted until SENPI_MACOS_RUNNER names another pool (senpi#3457)",
	"shell-prebuild.yml#build@windows-latest": "Windows shell build: hosted until SENPI_WINDOWS_RUNNER names another pool (senpi#3457)",
	"shell-prebuild.yml#build@windows-11-arm": "Windows arm64 shell build: hosted arm image required",
	"shell-e2e.yml#install-matrix@windows-latest": "Windows: no InstaBox or E2B Windows runner; SENPI_WINDOWS_RUNNER can name a Blacksmith pool (senpi#3457)",
	"shell-e2e.yml#install-matrix@windows-11-arm": "Windows arm64 installs: hosted arm image required",
};

// Key jobs that still break a rule, each with the pull request that removes the exception.
const KEY_JOB_EXCEPTIONS = {
	"issue-analysis.yml#analyze":
		"runs the agent over an untrusted issue with model auth: it stays on a fresh GitHub-hosted runner, and the install is the agent it runs",
};

const triggersOf = (on) => (typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {}));
// Each trigger's runs, as `[label, github context, trusted]`.
const TRIGGER_CONTEXTS = {
	push: [["push", RUNNER_CONTEXTS.push, true]],
	workflow_dispatch: [["workflow_dispatch", RUNNER_CONTEXTS.workflow_dispatch, true]],
	schedule: [["schedule", RUNNER_CONTEXTS.schedule, true]],
	workflow_run: [["workflow_run", { event_name: "workflow_run", repository: REPOSITORY, event: { workflow_run: {} } }, true]],
	pull_request: [
		["same-repository pull request", RUNNER_CONTEXTS["same-repository pull request"], true],
		["fork pull request", RUNNER_CONTEXTS["fork pull request"], false],
	],
	issues: [["issues", { event_name: "issues", repository: REPOSITORY, event: { issue: {} } }, false]],
	issue_comment: [["issue_comment", { event_name: "issue_comment", repository: REPOSITORY, event: { issue: {}, comment: {} } }, false]],
};

/** Every run a workflow's jobs see: its own triggers, and for a reusable workflow every caller's (with the caller's name). */
function contextsOf(file, seen = new Set()) {
	if (seen.has(file)) return [];
	seen.add(file);
	const workflow = workflows[file];
	const own = triggersOf(workflow.on).flatMap((trigger) => {
		if (trigger === "workflow_call") return [];
		const contexts = TRIGGER_CONTEXTS[trigger];
		assert.ok(contexts, `${file}: no runner context for trigger ${trigger}; add one to TRIGGER_CONTEXTS`);
		return contexts.map(([label, github, trusted]) => [label, { ...github, workflow: workflow.name }, trusted]);
	});
	const callers = files.filter((caller) =>
		Object.values(workflows[caller].jobs).some((job) => job.uses === `./.github/workflows/${file}`));
	return [...own, ...callers.flatMap((caller) => contextsOf(caller, new Set(seen)).map(([label, github, trusted]) =>
		[`${label} via ${caller}`, github, trusted]))];
}

/** The matrix rows a job's runs-on can see: `[row label, matrix]`, or one empty row when runs-on reads no matrix. */
function matrixRows(file, name, job) {
	const runsOn = String(job["runs-on"]);
	const key = runsOn.match(/matrix\.(\w+)/)?.[1];
	if (!key) return [[null, {}]];
	if (file === "native-prebuilds.yml" && name === "build") return nativeTargets.map((row) => [row.runner, row]);
	if (file === "shell-prebuild.yml" && name === "build") return job.strategy.matrix.include.map((row) => [row.runner, row]);
	const values = job.strategy?.matrix?.[key];
	const labels = Array.isArray(values) ? values : String(values ?? "").match(/(ubuntu|macos|windows)-[\w.]+/g);
	assert.ok(labels?.length, `${file}: ${name}: cannot list matrix.${key}`);
	return [...new Set(labels)].map((label) => [label, { [key]: label }]);
}

function secretsOf(job) {
	return [...JSON.stringify(job).matchAll(/secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]);
}

function holdsKey(job) {
	const permissions = job.permissions;
	return secretsOf(job).some((secret) => KEY_SECRETS.has(secret)) || permissions === "write-all" || permissions?.["id-token"] === "write";
}

const jobs = files.flatMap((file) =>
	Object.entries(workflows[file].jobs).filter(([, job]) => !job.uses).map(([name, job]) => ({ file, name, job, id: `${file}#${name}` })));

/** Every resolved runner of a job under each variable state: `{context, github, trusted, row, matrix, vars, label}`. */
function resolutions({ file, name, job }, states = VARIABLE_STATES) {
	return contextsOf(file).flatMap(([context, github, trusted]) =>
		matrixRows(file, name, job).flatMap(([row, matrix]) =>
			states.map((vars) => ({ context, github, trusted, row, matrix, vars, label: runnerFor(job, { github, matrix, vars }) }))));
}
/** The runners with no switch set: what runs today. */
const defaults = (entry) => resolutions(entry, [{}]);

describe("workflow runner policy (senpi#7894)", () => {
	it("knows every runner label a job can resolve to", () => {
		for (const entry of jobs) {
			for (const { context, row, label } of resolutions(entry)) {
				assert.ok(HOSTED.test(label) || NON_HOSTED(label), `${entry.id} (${context}${row ? `, ${row}` : ""}) resolves to ${label}`);
			}
		}
	});

	it("never sends a fork pull request, an issue or an issue comment to a non-hosted runner", () => {
		for (const entry of jobs) {
			for (const { context, trusted, row, label } of resolutions(entry)) {
				if (!trusted) assert.match(label, HOSTED, `${entry.id} (${context}${row ? `, ${row}` : ""})`);
			}
		}
	});

	it("runs trusted compute on InstaBox unless the job is listed with its reason", () => {
		const hosted = new Set();
		for (const entry of jobs) {
			if (holdsKey(entry.job)) continue;
			for (const { trusted, row, label } of defaults(entry)) {
				if (trusted && HOSTED.test(label)) hosted.add(row ? `${entry.id}@${row}` : entry.id);
			}
		}
		const unlisted = [...hosted].filter((id) => !(id in HOSTED_ALLOWED)).sort();
		assert.deepEqual(unlisted, [], "GitHub-hosted jobs without a reason in HOSTED_ALLOWED");
		const stale = Object.keys(HOSTED_ALLOWED).filter((id) => !hosted.has(id)).sort();
		assert.deepEqual(stale, [], "HOSTED_ALLOWED entries that no longer run hosted");
	});

	it("moves every macOS and Windows job with the switch for a trusted run, and never for a fork pull request", () => {
		const ignored = [];
		for (const entry of jobs) {
			for (const { context, github, trusted, row, matrix, label } of defaults(entry)) {
				const platform = PLATFORM_SWITCHES[label];
				if (!platform) continue;
				for (const wanted of platform.labels) {
					const moved = runnerFor(entry.job, { github, matrix, vars: { [platform.variable]: wanted } });
					const where = `${entry.id} (${context}${row ? `, ${row}` : ""}) with ${platform.variable}=${wanted}`;
					if (trusted && moved !== wanted) ignored.push(`${where} -> ${moved}`);
					if (!trusted) assert.equal(moved, label, where);
				}
				// A dispatch input picks the pool for its own run, ahead of the variable.
				if (trusted && github.event_name === "workflow_dispatch") {
					const picked = runnerFor(entry.job, {
						github: { ...github, event: { inputs: { [platform.input]: platform.labels[0] } } },
						matrix,
						vars: { [platform.variable]: platform.labels.at(-1) },
					});
					assert.equal(picked, platform.labels[0], `${entry.id} (${context}) dispatch input ${platform.input}`);
				}
			}
		}
		assert.deepEqual(ignored, [], "macOS/Windows jobs that ignore the runner switch");
	});

	it("keeps every key job GitHub-hosted, and free of install, build and test steps", () => {
		const broken = new Set();
		for (const entry of jobs.filter(({ job }) => holdsKey(job))) {
			const selfHosted = resolutions(entry).some(({ label }) => !HOSTED.test(label));
			const builds = (entry.job.steps ?? []).some((step) => BUILD_STEP.test(step.run ?? ""));
			if (selfHosted || builds) broken.add(entry.id);
		}
		const unlisted = [...broken].filter((id) => !(id in KEY_JOB_EXCEPTIONS)).sort();
		assert.deepEqual(unlisted, [], "key jobs on a non-hosted runner or with build steps");
		const stale = Object.keys(KEY_JOB_EXCEPTIONS).filter((id) => !broken.has(id)).sort();
		assert.deepEqual(stale, [], "KEY_JOB_EXCEPTIONS entries that no longer break a rule");
	});

	it("fails on a new hosted label, a key job on InstaBox and a key job that builds", () => {
		const probe = (job) => ({ file: "ci.yml", name: "probe", job, id: "ci.yml#probe" });
		const trustedHosted = resolutions(probe({ "runs-on": "ubuntu-latest", steps: [] })).some(({ trusted, label }) => trusted && HOSTED.test(label));
		assert.ok(trustedHosted, "a literal ubuntu-latest job is caught as trusted hosted compute");
		const keyOnBox = { "runs-on": "instabox-small", steps: [{ env: { T: "${{ secrets.NPM_TOKEN }}" }, run: "true" }] };
		assert.ok(holdsKey(keyOnBox) && resolutions(probe(keyOnBox)).some(({ label }) => !HOSTED.test(label)));
		const forkOnBox = resolutions(probe({ "runs-on": "instabox-large", steps: [] })).some(({ trusted, label }) => !trusted && !HOSTED.test(label));
		assert.ok(forkOnBox, "a literal InstaBox job is caught on a fork pull request");
		assert.ok(BUILD_STEP.test("npm ci --ignore-scripts") && BUILD_STEP.test("npm run build"));
	});
});
