#!/usr/bin/env node

// Runner policy for every workflow (senpi#9084, replacing senpi#7894). This repository is public, so its standard
// GitHub-hosted runners cost nothing, and a paid runner is reached only through a positive allowlist:
// - a release path: a workflow_dispatch of publish-npm.yml or build-binaries.yml, or build-binaries.yml on a v* tag
//   push, recognised by the run's workflow_ref (a called workflow sees its caller's) and event. Only the jobs in
//   RELEASE_RUNNERS use InstaBox there; macOS/Windows rows follow the SENPI_MACOS_RUNNER / SENPI_WINDOWS_RUNNER switch;
// - optionally, a pull request from a branch of this repository whose author is listed in
//   SENPI_TEAM_PR_RUNNER_AUTHORS (a comma-separated list of logins): its macOS/Windows jobs follow the switch, and nothing else
//   moves (its Linux jobs stay hosted).
// Every other run (a fork, a pull request without a head, an unlisted author, a push, a schedule, a dispatch of a
// routine workflow, an issue event, an unrecognised event) resolves to a GitHub-hosted label whatever the variables
// hold. A key job (npm, bucket, automation or model credentials, OIDC) stays minimal and GitHub-hosted.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";
import {
	evaluateExpression,
	PLATFORM_SWITCHES,
	pullRequestEvent,
	REPOSITORY,
	RUNNER_CONTEXTS,
	runnerFor,
	TEAM_AUTHORS_VARIABLE,
	workflowRef,
} from "./workflow-text.test-support.mjs";

const workflowDir = new URL("../.github/workflows/", import.meta.url);
const files = readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file)).sort();
const workflows = Object.fromEntries(files.map((file) => [file, parse(readFileSync(new URL(file, workflowDir), "utf8"))]));
const nativeTargets = JSON.parse(readFileSync(new URL("./native-prebuild-targets.json", import.meta.url), "utf8"));

const HOSTED = /^(ubuntu|macos|windows)-[\w.-]+$/;
const SWITCH_LABELS = Object.values(PLATFORM_SWITCHES).flatMap(({ labels }) => labels);
const NON_HOSTED = (label) => /^instabox-(small|medium|large|macos)$/.test(label) || SWITCH_LABELS.includes(label);

const TEAM_AUTHOR = "team-member";
const TEAM = { [TEAM_AUTHORS_VARIABLE]: `other,${TEAM_AUTHOR},last` };
const SWITCHES = (index = 0) =>
	Object.fromEntries(Object.values(PLATFORM_SWITCHES).map(({ variable, labels }) => [variable, labels[index % labels.length]]));
// The variable states a run can see: none, each switch label alone, each with the team list, and the team list alone.
const VARIABLE_STATES = [
	{},
	TEAM,
	...Object.values(PLATFORM_SWITCHES).flatMap(({ variable, labels }) =>
		labels.flatMap((label) => [{ [variable]: label }, { [variable]: label, ...TEAM }])),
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

// The only jobs that use InstaBox, and only on a release path with no switch set (`<file>#<job>`, or `#<job>@<row>` for
// one matrix row): a release must not wait in the shared hosted queue (senpi#8489). Every other job is hosted.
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
const RELEASE_WORKFLOWS = ["publish-npm.yml", "build-binaries.yml"];
// Release-side workflows whose macOS/Windows rows follow the switch on a release path only, never for a team pull
// request: a pull request plans only the Linux prebuilds there.
const RELEASE_ONLY_SWITCH = new Set(["native-prebuilds.yml"]);
const context = (event_name, extra = {}) => ({ event_name, repository: REPOSITORY, event: {}, ...extra });
const pullRequest = (headRepo, author) => context("pull_request", { event: pullRequestEvent(headRepo, author) });
// Each trigger's runs, as `[label, github context]`; `top` is the file whose workflow_ref the run carries.
const triggerContexts = (trigger, top) => ({
	push: top === "build-binaries.yml"
		? [["tag push", context("push", { ref: "refs/tags/v2026.12.20" })]]
		: [["push to main", context("push", { ref: "refs/heads/main" })], ["tag push", context("push", { ref: "refs/tags/v2026.12.20" })]],
	workflow_dispatch: [["dispatch", context("workflow_dispatch", { ref: "refs/heads/main", event: { inputs: {} } })]],
	schedule: [["schedule", context("schedule", { ref: "refs/heads/main" })]],
	workflow_run: [["workflow_run", context("workflow_run", { ref: "refs/heads/main", event: { workflow_run: {} } })]],
	pull_request: [
		["fork pull request", pullRequest("someone/senpi", TEAM_AUTHOR)],
		["same-repository pull request, unlisted author", pullRequest(REPOSITORY, "outsider")],
		["same-repository pull request, team author", pullRequest(REPOSITORY, TEAM_AUTHOR)],
		["pull request without a head", pullRequest(null, TEAM_AUTHOR)],
	],
	issues: [["issues", context("issues", { event: { issue: {} } })]],
	issue_comment: [["issue_comment", context("issue_comment", { event: { issue: {}, comment: {} } })]],
})[trigger];

/** Every run a workflow's jobs see: its own triggers, and for a reusable workflow every caller's (with its github context). */
function contextsOf(file, seen = new Set()) {
	if (seen.has(file)) return [];
	seen.add(file);
	const workflow = workflows[file];
	const own = triggersOf(workflow.on).flatMap((trigger) => {
		if (trigger === "workflow_call") return [];
		const contexts = triggerContexts(trigger, file);
		assert.ok(contexts, `${file}: no runner context for trigger ${trigger}; add one to triggerContexts`);
		return contexts.map(([label, github]) => [label, { ...github, workflow: workflow.name, workflow_ref: workflowRef(file, github.ref) }]);
	});
	const callers = files.filter((caller) =>
		Object.values(workflows[caller].jobs).some((job) => job.uses === `./.github/workflows/${file}`));
	return [...own, ...callers.flatMap((caller) => contextsOf(caller, new Set(seen)).map(([label, github]) => [`${label} via ${caller}`, github]))];
}

/** The independent oracle for a release path: the top workflow file and the event, never the run's name. */
function isReleasePath(github) {
	const top = github.workflow_ref?.slice(`${REPOSITORY}/.github/workflows/`.length).split("@")[0];
	if (!github.workflow_ref?.startsWith(`${REPOSITORY}/.github/workflows/`) || !RELEASE_WORKFLOWS.includes(top)) return false;
	return github.event_name === "workflow_dispatch" || (top === "build-binaries.yml" && github.event_name === "push" && github.ref?.startsWith("refs/tags/v"));
}
/** The independent oracle for an eligible team pull request. */
function isTeamPullRequest(github, vars) {
	const pr = github.event?.pull_request;
	const listed = vars[TEAM_AUTHORS_VARIABLE] ? vars[TEAM_AUTHORS_VARIABLE].split(",") : [];
	return github.repository === REPOSITORY && github.event_name === "pull_request" && pr?.head?.repo?.full_name === REPOSITORY && listed.includes(pr?.user?.login);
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

/** Every resolved runner of a job under each variable state: `{context, github, row, matrix, vars, label}`. */
function resolutions({ file, name, job }, states = VARIABLE_STATES) {
	return contextsOf(file).flatMap(([context, github]) =>
		matrixRows(file, name, job).flatMap(([row, matrix]) =>
			states.map((vars) => ({ context, github, row, matrix, vars, label: runnerFor(job, { github, matrix, vars }) }))));
}
const where = ({ id }, { context, row, vars }) => `${id} (${context}${row ? `, ${row}` : ""}, vars ${JSON.stringify(vars)})`;
const job = (file, name) => ({ file, name, job: workflows[file].jobs[name], id: `${file}#${name}` });
const resolve = (file, name, github, vars = {}, matrix = {}, inputs = {}) => runnerFor(workflows[file].jobs[name], { github, matrix, vars, inputs });
const named = (file, github) => ({ ...github, workflow: workflows[file].name, workflow_ref: workflowRef(file, github.ref) });

describe("workflow runner policy (senpi#9084)", () => {
	it("knows every runner label a job can resolve to", () => {
		for (const entry of jobs) {
			for (const resolution of resolutions(entry)) {
				assert.ok(HOSTED.test(resolution.label) || NON_HOSTED(resolution.label), `${where(entry, resolution)} -> ${resolution.label}`);
			}
		}
	});

	it("reaches a paid runner only on a release path or through the switch for an eligible team pull request", () => {
		for (const entry of jobs) {
			for (const resolution of resolutions(entry)) {
				const { github, vars, label } = resolution;
				if (HOSTED.test(label)) continue;
				const switched = Object.values(PLATFORM_SWITCHES).some(({ variable }) => vars[variable] === label);
				const allowed = isReleasePath(github) || (isTeamPullRequest(github, vars) && switched);
				assert.ok(allowed, `${where(entry, resolution)} -> ${label}`);
			}
		}
	});

	it("keeps InstaBox to the listed release jobs, and every one of them on InstaBox on its release path", () => {
		const dedicated = new Set();
		for (const entry of jobs) {
			for (const { github, row, label } of resolutions(entry, [{}])) {
				if (!HOSTED.test(label)) dedicated.add(row ? `${entry.id}@${row}` : entry.id);
				if (!HOSTED.test(label)) assert.ok(isReleasePath(github), `${entry.id} uses ${label} off a release path`);
			}
		}
		assert.deepEqual([...dedicated].sort(), [...RELEASE_RUNNERS].sort(), "jobs on a dedicated runner with no switch set");
	});

	it("moves every macOS and Windows job with the switch exactly where it may, and nowhere else", () => {
		for (const entry of jobs) {
			for (const resolution of resolutions(entry, [{}, TEAM])) {
				const platform = PLATFORM_SWITCHES[resolution.label];
				if (!platform) continue;
				for (const wanted of platform.labels) {
					const vars = { ...resolution.vars, [platform.variable]: wanted };
					const moved = runnerFor(entry.job, { github: resolution.github, matrix: resolution.matrix, vars });
					const may = isReleasePath(resolution.github) || (!RELEASE_ONLY_SWITCH.has(entry.file) && isTeamPullRequest(resolution.github, vars));
					assert.equal(moved, may ? wanted : resolution.label, `${where(entry, { ...resolution, vars })}`);
				}
			}
		}
	});

	describe("regression scenarios", () => {
		const allVars = { ...SWITCHES(), ...TEAM };
		const prJobs = jobs.filter(({ file }) => contextsOf(file).some(([, github]) => github.event_name === "pull_request"));

		it("an outsider's fork pull request stays hosted even when its author is on the team list and every switch is set", () => {
			for (const entry of prJobs) {
				for (const [row, matrix] of matrixRows(entry.file, entry.name, entry.job)) {
					for (const [context, github] of contextsOf(entry.file).filter(([label]) => label.startsWith("fork pull request"))) {
						assert.match(runnerFor(entry.job, { github, matrix, vars: allVars }), HOSTED, `${entry.id} ${context} ${row ?? ""}`);
					}
				}
			}
		});

		it("a pull request whose payload has no head stays hosted, never trusted as this repository", () => {
			for (const entry of prJobs) {
				for (const [row, matrix] of matrixRows(entry.file, entry.name, entry.job)) {
					for (const [context, github] of contextsOf(entry.file).filter(([label]) => label.startsWith("pull request without a head"))) {
						assert.match(runnerFor(entry.job, { github, matrix, vars: allVars }), HOSTED, `${entry.id} ${context} ${row ?? ""}`);
					}
				}
			}
		});

		it("a push, schedule, dispatch or unrecognised event of a routine workflow stays hosted with every variable set", () => {
			const routine = jobs.filter(({ file }) => !RELEASE_WORKFLOWS.includes(file));
			const unknown = context("repository_dispatch", { ref: "refs/heads/main" });
			for (const entry of routine) {
				for (const [row, matrix] of matrixRows(entry.file, entry.name, entry.job)) {
					const own = contextsOf(entry.file).filter(([, github]) => github.event_name !== "pull_request" && !isReleasePath(github));
					for (const [label, github] of [...own, ["unrecognised event", named(entry.file, unknown)]]) {
						assert.match(runnerFor(entry.job, { github, matrix, vars: allVars }), HOSTED, `${entry.id} ${label} ${row ?? ""}`);
					}
				}
			}
			assert.equal(resolve("ci.yml", "macos-combined", RUNNER_CONTEXTS.push, allVars), "macos-latest");
			assert.equal(resolve("ci.yml", "windows-combined", RUNNER_CONTEXTS.push, allVars), "windows-latest");
		});

		it("a release path keeps InstaBox and the switch; the same jobs off it, or named Release by a pull request, stay hosted", () => {
			const publish = named("publish-npm.yml", context("workflow_dispatch", { ref: "refs/heads/main", event: { inputs: {} } }));
			const tag = named("build-binaries.yml", context("push", { ref: "refs/tags/v2026.12.20" }));
			const linux = nativeTargets.find((row) => row.linux);
			const mac = nativeTargets.find((row) => row.runner === "macos-latest");
			for (const github of [publish, tag]) {
				assert.equal(resolve("native-prebuilds.yml", "plan", github), "instabox-small");
				assert.equal(resolve("native-prebuilds.yml", "build", github, {}, linux), "instabox-large");
				assert.equal(resolve("native-prebuilds.yml", "build", github, {}, mac), "macos-latest");
				assert.equal(resolve("native-prebuilds.yml", "build", github, SWITCHES(), mac), PLATFORM_SWITCHES["macos-latest"].labels[0]);
			}
			// The runner the calling release passes in picks the pool ahead of the variable; off a release path it is ignored.
			const picked = { macos_runner: "blacksmith-6vcpu-macos-15" };
			assert.equal(resolve("native-prebuilds.yml", "build", tag, SWITCHES(), mac, picked), "blacksmith-6vcpu-macos-15");
			assert.equal(resolve("native-prebuilds.yml", "build", pullRequest(REPOSITORY, TEAM_AUTHOR), allVars, mac, picked), "macos-latest");
			const spoofs = [
				["own dispatch", named("native-prebuilds.yml", context("workflow_dispatch", { ref: "refs/heads/main", event: { inputs: {} } }))],
				["own push", named("native-prebuilds.yml", context("push", { ref: "refs/heads/main" }))],
				["build-binaries on a branch push", named("build-binaries.yml", context("push", { ref: "refs/heads/main" }))],
				["pull request named Release", { ...pullRequest(REPOSITORY, TEAM_AUTHOR), workflow: "Release", workflow_ref: workflowRef("publish-npm.yml", "refs/pull/1/merge") }],
				["another repository's Release", { ...publish, repository: "someone/senpi", workflow_ref: "someone/senpi/.github/workflows/publish-npm.yml@refs/heads/main" }],
			];
			// Matrix data comes from the checkout: off a release path it can only pick one of the hosted labels.
			const rows = [linux, mac, { linux: true, runner: "instabox-large" }, { linux: false, runner: "instabox-macos" }];
			for (const [label, github] of spoofs) {
				for (const name of ["plan", "save", "ready"]) assert.equal(resolve("native-prebuilds.yml", name, github, allVars), "ubuntu-latest", `${name} ${label}`);
				for (const row of rows) assert.match(resolve("native-prebuilds.yml", "build", github, allVars, row), HOSTED, `build ${label} ${JSON.stringify(row)}`);
			}
		});

		it("a team pull request reaches only the switched pool, only when listed and only when the switch is set", () => {
			const listed = pullRequest(REPOSITORY, TEAM_AUTHOR);
			for (const names of ["[broken", "other-team-member", "team-member-extra"]) {
				assert.equal(resolve("ci.yml", "macos-combined", listed, { ...SWITCHES(), [TEAM_AUTHORS_VARIABLE]: names }), "macos-latest");
			}
			assert.equal(resolve("ci.yml", "macos-combined", listed, { ...TEAM, SENPI_MACOS_RUNNER: "unknown-pool" }), "macos-latest");
			assert.equal(resolve("ci.yml", "windows-combined", listed, { ...TEAM, SENPI_WINDOWS_RUNNER: "unknown-pool" }), "windows-latest");
			const unlisted = pullRequest(REPOSITORY, "outsider");
			const mac = PLATFORM_SWITCHES["macos-latest"].labels[0];
			const win = PLATFORM_SWITCHES["windows-latest"].labels[0];
			assert.equal(resolve("ci.yml", "macos-combined", listed, { ...SWITCHES(), ...TEAM }), mac, "eligible");
			assert.equal(resolve("ci.yml", "windows-combined", listed, { ...SWITCHES(), ...TEAM }), win, "eligible");
			assert.equal(resolve("ci.yml", "macos-combined", listed, TEAM), "macos-latest", "capped: no pool named");
			assert.equal(resolve("ci.yml", "macos-combined", listed, SWITCHES()), "macos-latest", "capped: no team list");
			assert.equal(resolve("ci.yml", "macos-combined", listed, { ...SWITCHES(), [TEAM_AUTHORS_VARIABLE]: "" }), "macos-latest", "capped: empty list");
			assert.equal(resolve("ci.yml", "macos-combined", unlisted, allVars), "macos-latest", "unlisted author");
			// The team opt-in never moves a Linux job.
			for (const entry of prJobs) {
				for (const [row, matrix] of matrixRows(entry.file, entry.name, entry.job)) {
					const label = runnerFor(entry.job, { github: { ...listed, workflow_ref: workflowRef(entry.file, "refs/pull/1/merge") }, matrix, vars: allVars });
					assert.ok(HOSTED.test(label) || SWITCH_LABELS.includes(label), `${entry.id} ${row ?? ""} -> ${label}`);
				}
			}
		});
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
		const routineOnBox = resolutions(probe({ "runs-on": "instabox-small", steps: [] })).some(({ github, label }) => !isReleasePath(github) && !HOSTED.test(label));
		assert.ok(routineOnBox, "a routine job on InstaBox resolves off a release path");
		const keyOnBox = { "runs-on": "instabox-small", steps: [{ env: { T: "${{ secrets.NPM_TOKEN }}" }, run: "true" }] };
		assert.ok(holdsKey(keyOnBox) && resolutions(probe(keyOnBox)).some(({ label }) => !HOSTED.test(label)));
		assert.ok(BUILD_STEP.test("npm ci --ignore-scripts") && BUILD_STEP.test("npm run build"));
		const legacy = { "runs-on": "${{ (github.event.pull_request.head.repo.full_name || github.repository) == github.repository && vars.SENPI_MACOS_RUNNER || 'macos-latest' }}" };
		const headless = runnerFor(legacy, { github: pullRequest(null, TEAM_AUTHOR), vars: SWITCHES() });
		assert.ok(!HOSTED.test(headless), "the old head-or-repository fallback is caught as trusting a pull request without a head");
	});
});
