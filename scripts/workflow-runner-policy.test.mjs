#!/usr/bin/env node

// Runner policy for every workflow (senpi#7894). This repository is public, so:
// - compute (builds, tests, packaging, checks) runs on InstaBox for this repository's own push, dispatch, schedule,
//   workflow_run and same-repository pull request runs, and on GitHub-hosted runners for a fork pull request;
// - a fork pull request, an issue or an issue comment never reaches a non-hosted runner;
// - a job that holds a credential that matters (npm publish/dist-tag credentials, npm OIDC, artifact bucket keys,
//   model auth, the repository push token) runs on a GitHub-hosted runner and does no install, build or test;
// - any other GitHub-hosted job in a trusted run is listed below with the reason it cannot move.
// A new GitHub-hosted label, a key job on InstaBox or a key job that grows a build step fails this test.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { REPOSITORY, runnerFor } from "./workflow-text.test-support.mjs";

const workflowDir = new URL("../.github/workflows/", import.meta.url);
const files = readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file)).sort();
const workflows = Object.fromEntries(files.map((file) => [file, parse(readFileSync(new URL(file, workflowDir), "utf8"))]));
const nativeTargets = JSON.parse(readFileSync(new URL("./native-prebuild-targets.json", import.meta.url), "utf8"));

const HOSTED = /^(ubuntu|macos|windows)-[\w.-]+$/;
const SELF_HOSTED = /^instabox-(small|medium|large|macos)$/;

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
const HOSTED_ALLOWED = {
	"ci.yml#windows-combined": "Windows: no InstaBox or E2B Windows runner",
	"ci.yml#windows-combined-build": "Windows: no InstaBox or E2B Windows runner",
	"ci.yml#socket-secret-native-windows": "Windows: no InstaBox or E2B Windows runner",
	"ci.yml#python-kernel-windows": "Windows: no InstaBox or E2B Windows runner",
	"ci.yml#webview-kernel@windows-latest": "Windows: no InstaBox or E2B Windows runner",
	"read-summary-binary-parity.yml#parity@windows-latest": "Windows: no InstaBox or E2B Windows runner",
	"session-worker-compile.yml#relocated-worker@windows-latest": "Windows: no InstaBox or E2B Windows runner",
	"build-binaries.yml#smoke-test-binaries@windows-latest": "Windows: no InstaBox or E2B Windows runner",
	"native-prebuilds.yml#build@windows-latest": "Windows: no InstaBox or E2B Windows runner",
	// macOS legs: InstaBox macOS capacity is moved to in a follow-up (senpi#7894).
	"ci.yml#macos-combined": "macOS: moves to instabox-macos in a follow-up (senpi#7894)",
	"read-summary-binary-parity.yml#parity@macos-latest": "macOS: moves to instabox-macos in a follow-up (senpi#7894)",
	"session-worker-compile.yml#relocated-worker@macos-latest": "macOS: moves to instabox-macos in a follow-up (senpi#7894)",
	"build-binaries.yml#smoke-test-binaries@macos-latest": "macOS: moves to instabox-macos in a follow-up (senpi#7894)",
	"native-prebuilds.yml#build@macos-latest": "macOS: moves to instabox-macos in a follow-up (senpi#7894)",
	"pty-prebuild-refresh.yml#build": "macOS: moves to instabox-macos in a follow-up (senpi#7894)",
	// The release pipeline's jobs move in their own pull requests (senpi#7894).
	"build-binaries.yml#smoke-test-binaries@ubuntu-latest": "release pipeline: moves in its own pull request (senpi#7894)",
	"build-binaries.yml#stage-github-release": "release pipeline: moves in its own pull request (senpi#7894)",
	"build-binaries.yml#publish-npm": "release pipeline: moves in its own pull request (senpi#7894)",
	"build-binaries.yml#finalize-release": "release pipeline: moves in its own pull request (senpi#7894)",
	"native-prebuilds.yml#plan": "release pipeline: moves in its own pull request (senpi#7894)",
	"native-prebuilds.yml#save": "release pipeline: moves in its own pull request (senpi#7894)",
	"native-prebuilds.yml#ready": "release pipeline: moves in its own pull request (senpi#7894)",
	"native-prebuilds.yml#build@ubuntu-latest": "release pipeline: moves in its own pull request (senpi#7894)",
	"publish-model-catalog.yml#generate": "key split: moves in its own pull request (senpi#7894)",
	"opengateway-catalog-refresh.yml#dry-run": "key split: moves in its own pull request (senpi#7894)",
};

// Key jobs that still break a rule, each with the pull request that removes the exception.
const KEY_JOB_EXCEPTIONS = {
	"issue-analysis.yml#analyze":
		"runs the agent over an untrusted issue with model auth: it stays on a fresh GitHub-hosted runner, and the install is the agent it runs",
	"publish-npm.yml#stamp": "builds and pushes the release commit in one InstaBox job; split in its own pull request (senpi#7894)",
	"publish-npm.yml#preflight": "reads whether the push token is set; moves with the stamp split (senpi#7894)",
	"publish-npm.yml#release": "installs and builds before the OIDC publish; split in its own pull request (senpi#7894)",
	"model-catalog-refresh.yml#refresh": "regenerates and opens the refresh PR in one job; split in its own pull request (senpi#7894)",
	"opengateway-catalog-refresh.yml#refresh": "regenerates and opens the refresh PR in one job; split in its own pull request (senpi#7894)",
};

const triggersOf = (on) => (typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {}));
const pullRequest = (fork) => ({
	event_name: "pull_request",
	repository: REPOSITORY,
	event: { pull_request: { head: { repo: { full_name: fork ? "someone/senpi" : REPOSITORY, fork } } } },
});
// Each trigger's runs, as `[label, github context, trusted]`.
const TRIGGER_CONTEXTS = {
	push: [["push", { event_name: "push", repository: REPOSITORY, event: {} }, true]],
	workflow_dispatch: [["workflow_dispatch", { event_name: "workflow_dispatch", repository: REPOSITORY, event: { inputs: {} } }, true]],
	schedule: [["schedule", { event_name: "schedule", repository: REPOSITORY, event: {} }, true]],
	workflow_run: [["workflow_run", { event_name: "workflow_run", repository: REPOSITORY, event: { workflow_run: {} } }, true]],
	pull_request: [
		["same-repository pull request", pullRequest(false), true],
		["fork pull request", pullRequest(true), false],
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

/** Every resolved runner of a job: `{context, trusted, row, label}`. */
function resolutions({ file, name, job }) {
	return contextsOf(file).flatMap(([context, github, trusted]) =>
		matrixRows(file, name, job).map(([row, matrix]) => ({ context, trusted, row, label: runnerFor(job, { github, matrix }) })));
}

describe("workflow runner policy (senpi#7894)", () => {
	it("knows every runner label a job can resolve to", () => {
		for (const entry of jobs) {
			for (const { context, row, label } of resolutions(entry)) {
				assert.ok(HOSTED.test(label) || SELF_HOSTED.test(label), `${entry.id} (${context}${row ? `, ${row}` : ""}) resolves to ${label}`);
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
			for (const { trusted, row, label } of resolutions(entry)) {
				if (trusted && HOSTED.test(label)) hosted.add(row ? `${entry.id}@${row}` : entry.id);
			}
		}
		const unlisted = [...hosted].filter((id) => !(id in HOSTED_ALLOWED)).sort();
		assert.deepEqual(unlisted, [], "GitHub-hosted jobs without a reason in HOSTED_ALLOWED");
		const stale = Object.keys(HOSTED_ALLOWED).filter((id) => !hosted.has(id)).sort();
		assert.deepEqual(stale, [], "HOSTED_ALLOWED entries that no longer run hosted");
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
