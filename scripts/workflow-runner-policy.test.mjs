#!/usr/bin/env node

// Runner policy for every workflow (senpi#9084, replacing senpi#7894). This repository is public, so its standard
// GitHub-hosted runners cost nothing:
// - routine compute (pull requests from branches and forks, pushes, schedules, dispatches, workflow_run follow-ups) runs
//   on GitHub-hosted runners;
// - a dedicated runner is used only by the release jobs listed in RELEASE_RUNNERS, and only in a trusted, non pull
//   request run; anything else fails closed to GitHub-hosted;
// - a fork pull request, an issue or an issue comment never reaches a non-hosted runner;
// - a job that holds a credential that matters (npm publish/dist-tag credentials, npm OIDC, artifact bucket keys,
//   model auth, the repository push token) runs on a GitHub-hosted runner and does no install, build or test;
// - every macOS and Windows job follows the runner switch (senpi#3457): the repository variable SENPI_MACOS_RUNNER /
//   SENPI_WINDOWS_RUNNER (or the run's dispatch input) moves it to the pool it names for a trusted run, and a fork pull
//   request keeps it GitHub-hosted whatever the variable holds.
// A routine job on a dedicated runner, a release job that drops off its list, a key job on InstaBox, a key job that
// grows a build step, a pull request workflow without per-PR cancellation or a macOS/Windows job that ignores the
// switch fails this test.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { evaluateExpression, PLATFORM_SWITCHES, REPOSITORY, RUNNER_CONTEXTS, runnerFor } from "./workflow-text.test-support.mjs";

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

// The only jobs that run on a dedicated runner with no switch set (`<file>#<job>`, or `#<job>@<row>` for one matrix
// row): the release path, which must not wait in the shared hosted queue (senpi#8489). Every other job is hosted.
const RELEASE_RUNNERS = [
	"build-binaries.yml#build",
	"build-binaries.yml#finalize-release",
	"build-binaries.yml#publish-npm",
	"build-binaries.yml#smoke-test-binaries@ubuntu-latest",
	"build-binaries.yml#stage-github-release",
	"native-prebuilds.yml#build@ubuntu-latest",
	"native-prebuilds.yml#plan",
	"native-prebuilds.yml#ready",
	"native-prebuilds.yml#save",
	"publish-npm.yml#finalize-github-release",
	"publish-npm.yml#forced-rest",
	"publish-npm.yml#forced-shard",
	"publish-npm.yml#pack",
	"publish-npm.yml#preflight",
	"publish-npm.yml#require-version",
	"publish-npm.yml#stamp",
];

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

describe("workflow runner policy (senpi#9084)", () => {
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

	it("runs routine compute GitHub-hosted and keeps dedicated runners to the listed release jobs", () => {
		const dedicated = new Set();
		for (const entry of jobs) {
			for (const { context, github, trusted, row, label } of defaults(entry)) {
				if (HOSTED.test(label)) continue;
				const id = row ? `${entry.id}@${row}` : entry.id;
				dedicated.add(id);
				// A release job's dedicated runner is for trusted, non pull request runs only; the rest fail closed.
				assert.ok(trusted && github.event_name !== "pull_request", `${id} (${context}) resolves to ${label}`);
			}
		}
		assert.deepEqual([...dedicated].sort(), [...RELEASE_RUNNERS].sort(), "jobs on a dedicated runner with no switch set");
	});

	it("cancels the superseded run of every pull request workflow, per pull request", () => {
		for (const file of files.filter((name) => triggersOf(workflows[name].on).includes("pull_request"))) {
			// A caller without its own group runs under the group of the workflow it calls.
			const called = Object.values(workflows[file].jobs).map((job) => job.uses?.replace("./.github/workflows/", ""));
			const owner = workflows[file].concurrency ? file : called.find((name) => workflows[name]?.concurrency);
			assert.ok(owner, `${file}: no concurrency group`);
			const { group, "cancel-in-progress": cancel } = workflows[owner].concurrency;
			assert.match(String(group), /github\.ref\b|github\.event\.pull_request\.number/, `${file}: group is not per pull request`);
			const github = RUNNER_CONTEXTS["same-repository pull request"];
			const cancels = typeof cancel === "boolean" ? cancel : evaluateExpression(String(cancel).replace(/^\$\{\{|\}\}$/g, ""), { github });
			assert.equal(cancels, true, `${file}: a newer pull request push does not cancel the older run`);
		}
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

	it("fails on a routine job on InstaBox, a key job on InstaBox and a key job that builds", () => {
		const probe = (job) => ({ file: "ci.yml", name: "probe", job, id: "ci.yml#probe" });
		const routineOnBox = defaults(probe({ "runs-on": "instabox-small", steps: [] })).some(({ trusted, label }) => trusted && !HOSTED.test(label));
		assert.ok(routineOnBox && !RELEASE_RUNNERS.includes("ci.yml#probe"), "a routine job on InstaBox is caught outside the release list");
		const keyOnBox = { "runs-on": "instabox-small", steps: [{ env: { T: "${{ secrets.NPM_TOKEN }}" }, run: "true" }] };
		assert.ok(holdsKey(keyOnBox) && resolutions(probe(keyOnBox)).some(({ label }) => !HOSTED.test(label)));
		const forkOnBox = resolutions(probe({ "runs-on": "instabox-large", steps: [] })).some(({ trusted, label }) => !trusted && !HOSTED.test(label));
		assert.ok(forkOnBox, "a literal InstaBox job is caught on a fork pull request");
		assert.ok(BUILD_STEP.test("npm ci --ignore-scripts") && BUILD_STEP.test("npm run build"));
	});
});
