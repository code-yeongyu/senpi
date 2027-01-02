#!/usr/bin/env node

// senpi#10065: exercise every event and reusable caller, including hostile runner
// overrides and both outcomes of the release capacity probe.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { evaluateExpression, REPOSITORY, RUNNER_CONTEXTS, runnerFor } from "./workflow-text.test-support.mjs";

const workflowDir = new URL("../.github/workflows/", import.meta.url);
const files = readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file)).sort();
const workflows = Object.fromEntries(files.map((file) => [file, parse(readFileSync(new URL(file, workflowDir), "utf8"))]));
const nativeTargets = JSON.parse(readFileSync(new URL("./native-prebuild-targets.json", import.meta.url), "utf8"));

const HOSTED = /^(ubuntu|macos|windows)-[\w.-]+$/;
const NON_HOSTED = (label) => /^instabox-(small|medium|large)$/.test(label);
const VARIABLE_STATES = [{}, { SENPI_MACOS_RUNNER: "instabox-macos", SENPI_WINDOWS_RUNNER: "blacksmith-4vcpu-windows-2025" }];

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
const BUILD_STEP = /\b(npm (ci|install)\b|npm run (build|check|test)|bun install|bun run (build|check|test)|vitest|cargo (build|test)|napi build|npx tsx|shell-pack\.mjs|npm pack)/;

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

function resolutions({ file, name, job }, states = VARIABLE_STATES) {
	return contextsOf(file).flatMap(([context, github, trusted]) =>
		matrixRows(file, name, job).flatMap(([row, matrix]) =>
			states.flatMap((vars) => ["hosted", "instabox"].map((pool) => {
				const inputs = { release_pool: pool, probe_only: true, dry_run: true };
				const needs = { pool: { outputs: { pool } } };
				const label = runnerFor(job, { github, matrix, vars, inputs, needs });
				return { context, github, trusted, row, matrix, vars, label };
			}))));
}
const defaults = (entry) => resolutions(entry, [{}]);

// senpi#10072: npm and shell tarballs, release refs and their checksum outputs are produced on hosted Ubuntu.
function producesReleaseInputs(job) {
	return Object.keys(job.outputs ?? {}).some((key) => key.endsWith("_sha256")) ||
		job.steps?.some(({ run }) => /\b(?:npm pack|npm run release|git (?:commit|tag|bundle create)|scripts\/(?:publish|shell-pack|release)\.mjs|sha256sum)\b/.test(run ?? ""));
}

function assertPlacement(entry) {
	const { file, job } = entry;
	for (const { context, github, label } of resolutions(entry)) {
		const release = github.event_name === "workflow_dispatch" && (
				(file === "publish-npm.yml" && ["preflight", "forced-rest", "forced-shard", "wait-npm-propagation", "shell-wait"].includes(entry.name)) ||
				(file === "build-binaries.yml" && entry.name === "probe")
			);
		const uploadsFiles = job.steps?.some(step => step.uses?.startsWith("actions/upload-artifact@") &&
			!step.with?.name?.startsWith("forced-suite-result-"));
		if (!release || producesReleaseInputs(job) || uploadsFiles || holdsKey(job) || secretsOf(job).length > 0 || job.permissions?.contents === "write" || job.permissions?.actions === "write") {
			assert.match(label, HOSTED, `${entry.id} (${context}) must stay on GitHub`);
		}
	}
}

// A shared native job or step may use a cache only when its guard requires a non-release build.
function excludesFreshBuild(condition) {
	if (typeof condition !== "string" || condition.includes("||")) return false;
	const expression = condition.replace(/^\$\{\{|\}\}$/g, "");
	return /^\s*(?:!cancelled\(\)\s*&&\s*)?!inputs\.fresh\s*(?:&&|$)/.test(expression);
}

function usesCache(action, options = {}, native) {
	if (/^actions\/cache(?:\/|$)|\/rust-cache$/.test(action)) return true;
	if (action === "oven-sh/setup-bun" && options["no-cache"] !== true) return true;
	if (action === "actions/setup-node" && options["package-manager-cache"] !== false) return true;
	if (options.cache === undefined || options.cache === "") return false;
	// A conditional cache must be empty for every live matrix row, independent of platform and event.
	return !(native && action === "actions/setup-node" &&
		/^\$\{\{\s*!inputs\.fresh\s*&&\s*'[^']+'\s*\|\|\s*''\s*\}\}$/.test(options.cache));
}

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

	it("allows only release compute on InstaBox and rejects any paid PR path, including same-repository callers", () => {
		for (const entry of jobs) assertPlacement(entry);
		for (const file of ["ci.yml", "native-prebuilds.yml"]) {
			const job = { "runs-on": "${{ github.event_name == 'pull_request' && github.event.pull_request.head.repo.fork != true && 'instabox-large' || 'ubuntu-latest' }}" };
			assert.throws(() => assertPlacement({ file, name: "probe", job }), /same-repository pull request/);
		}
	});

	it("builds all downloadable release files and their checksums on hosted runners for either pool", () => {
		const producers = jobs.filter(({ file, job }) => ["publish-npm.yml", "build-binaries.yml"].includes(file) && producesReleaseInputs(job));
		for (const name of ["pack", "shell-pack", "stamp", "build"]) assert.ok(producers.some((entry) => entry.name === name), name);
		for (const { id, job } of producers) assert.equal(job["runs-on"], "ubuntu-latest", id);
	});

	// senpi#10065: shell artifacts are built in a separate run. Follow reusable calls from all three entry points.
	it("keeps every live release job free of cache restores and saves, including setup action defaults", () => {
		const releaseFiles = new Set(["publish-npm.yml", "build-binaries.yml", "shell-prebuild.yml", "release-native-early.yml"]);
		const violations = [];
		for (const file of releaseFiles) {
			const native = file === "native-prebuilds.yml";
			for (const [name, job] of Object.entries(workflows[file].jobs)) {
				const id = `${file}#${name}`;
				if (job.uses) {
					const callee = job.uses.replace(/^\.\/\.github\/workflows\//, "");
					assert.ok(workflows[callee], `${id} must call an inspected workflow`);
					releaseFiles.add(callee);
					if (callee === "native-prebuilds.yml") {
						for (const inputs of [{}, { dry_run: false }]) {
								if (typeof job.with.fresh === "string") assert.equal(evaluateExpression(job.with.fresh.slice(3, -2), { inputs }), true, id);
								else assert.equal(job.with.fresh, true, id);
						}
					}
				}
				if (native && excludesFreshBuild(job.if)) continue;
				for (const step of job.steps ?? []) {
					if (!step.uses || (native && excludesFreshBuild(step.if))) continue;
					const action = step.uses.split("@")[0].toLowerCase();
					if (usesCache(action, step.with, native)) violations.push(`${id}: ${action}`);
				}
			}
		}
		assert.deepEqual(violations, []);
	});

	it("accepts no paid macOS or Windows override from a variable or dispatch input", () => {
		for (const { id, job } of jobs) {
			assert.doesNotMatch(job["runs-on"], /vars\.|inputs\.(?:macos|windows)_runner/, id);
		}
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

	it("catches a paid Linux job, a key job on InstaBox and a key job that builds", () => {
		const probe = (job) => ({ file: "ci.yml", name: "probe", job, id: "ci.yml#probe" });
		const trustedOnly = { "runs-on": "${{ github.event.pull_request.head.repo.fork != true && 'instabox-large' || 'ubuntu-latest' }}", steps: [] };
		assert.ok(defaults(probe(trustedOnly)).some(({ label }) => !HOSTED.test(label)), "a paid runner for trusted runs only is caught");
		const keyOnBox = { "runs-on": "instabox-small", steps: [{ env: { T: "${{ secrets.NPM_TOKEN }}" }, run: "true" }] };
		assert.ok(holdsKey(keyOnBox) && resolutions(probe(keyOnBox)).some(({ label }) => !HOSTED.test(label)));
		const forkOnBox = resolutions(probe({ "runs-on": "instabox-large", steps: [] })).some(({ trusted, label }) => !trusted && !HOSTED.test(label));
		assert.ok(forkOnBox, "a literal InstaBox job is caught on a fork pull request");
		assert.ok(BUILD_STEP.test("npm ci --ignore-scripts") && BUILD_STEP.test("npm run build"));
	});
});
