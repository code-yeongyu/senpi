#!/usr/bin/env node

// The admission check of publish-npm.yml's shell mode:
//   DISPATCH_INPUTS='<toJSON(inputs)>' node scripts/shell-release-guard.mjs --run <shell-prebuild run id>
// It refuses unless this is a shell-only dispatch on main, the run is a green shell-prebuild.yml run on main that
// built today's candidate, npm knows both package names, and the candidate's version was never published. npm answers
// 404 for a version it is still scanning, so "never published" is read from the publisher's own runs first. These are
// the guards of `dispatch` in specs/tla/shell-pin-chain.tla.ts; a version published for one arch only is abandoned.

import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { assertRegistryPackagesKnown, queryNpmRegistry } from "./npm-registry.mjs";
import { assertLiveRunOnMain } from "./release-ref-guard.mjs";
import { isMainScript, readShellPin, shellPackageName, targetsOf } from "./shell-pin.mjs";

const PREBUILD_WORKFLOW = ".github/workflows/shell-prebuild.yml";
const PUBLISH_WORKFLOW = ".github/workflows/publish-npm.yml";
const SHELL_INPUTS = new Set(["shell_run_id", "dry_run"]);

// Job names as GitHub renders them: the build matrix joins its row values, a reusable-workflow job is "<caller> / <job>".
const requiredJobs = (targets) => targets.flatMap((target) => {
	// The Windows legs carried the arch alone before there were others.
	const host = target.replace("win32-", "");
	const legs = target.startsWith("win32-") ? ["oracle", "git-free"] : ["oracle"];
	return [
		{ label: `build ${target}`, matches: (name) => name.startsWith("build (") && name.slice("build (".length, -1).split(", ").includes(target) },
		...legs.map((leg) => ({
			label: `conformance ${host} / ${leg}`,
			matches: (name) => name.startsWith(`shell conformance (${host} / ${leg})`),
		})),
	];
});

export function assertShellDispatch({ env, inputs }) {
	// A dry run rehearses the live run, so it is held to main too.
	assertLiveRunOnMain({ dryRun: false, env, what: "shell publication" });
	const set = Object.entries(inputs)
		.filter(([name, value]) => !(name === "pool" && (value === "auto" || value === "hosted")))
		.filter(([name, value]) => !SHELL_INPUTS.has(name) && value !== "" && value !== false && value !== null)
		.map(([name]) => name);
	if (set.length > 0) throw new Error(`shell_run_id publishes only the shell packages; clear these inputs: ${set.join(", ")}`);
}

/**
 * `run` and `jobs` are GitHub's REST objects. `relation` is how the dispatched commit compares to the run's commit;
 * `testedPin` and `pin` are native/shell/pin.json at the run's commit and at the dispatched commit.
 */
export function assertTestedRun({ run, jobs, relation, testedPin, pin }) {
	const refuse = (reason) => {
		throw new Error(`run ${run.id} ${reason}`);
	};
	if (run.path !== PREBUILD_WORKFLOW) refuse(`belongs to ${run.path}, not ${PREBUILD_WORKFLOW}`);
	if (run.event !== "push" && run.event !== "workflow_dispatch") refuse(`was started by ${run.event}, not push or workflow_dispatch`);
	if (run.head_branch !== "main") refuse(`ran on ${run.head_branch}, not main`);
	if (run.conclusion !== "success") refuse(`is ${run.conclusion ?? run.status}, not success`);
	if (!pin.candidate) throw new Error("native/shell/pin.json has no candidate to publish");
	for (const { label, matches } of requiredJobs(targetsOf(pin.candidate))) {
		const found = jobs.filter(({ name }) => matches(name));
		if (found.length !== 1) refuse(`has ${found.length} jobs for ${label}, expected 1`);
		if (found[0].conclusion !== "success") refuse(`has ${label} ${found[0].conclusion ?? found[0].status}, not success`);
	}
	if (relation !== "ahead" && relation !== "identical") refuse(`tested ${run.head_sha}, which is not an ancestor of the dispatched commit (${relation})`);
	if (!isDeepStrictEqual(testedPin.candidate, pin.candidate)) {
		refuse(`tested candidate ${JSON.stringify(testedPin.candidate)}, main now has ${JSON.stringify(pin.candidate)}`);
	}
}

/** `view(spec, field)` answers an `npm view`, or null when npm does not have `spec`. */
export function assertUnpublished({ version, targets, view }) {
	const names = targets.map(shellPackageName);
	assertRegistryPackagesKnown(names, (name) => view(name, "name"));
	const taken = names.filter((name) => view(`${name}@${version}`, "version") !== null);
	if (taken.length === names.length) throw new Error(`${version} is already published for every target; promote it or raise candidate.version`);
	if (taken.length > 0) {
		throw new Error(`${version} is abandoned: npm has it for ${taken.join(", ")} only. Set candidate.version to the next patch version`);
	}
}

/**
 * `attempts` are the shell-release jobs that got as far as recording `version`. A publish step that ran is taken as
 * accepted unless npm refused it, and only an attempt npm refused at its first target leaves the version free.
 */
export function assertNeverAttempted({ version, targets, attempts }) {
	for (const { run_id: runId, steps } of attempts) {
		const ended = targets.map((target) => steps.find(({ name }) => name === `Publish ${target}`)?.conclusion);
		const [first, ...others] = ended;
		if (first === "skipped" || (first === "failure" && others.every((one) => one === "skipped"))) continue;
		if (ended.every((one) => one === "success")) {
			throw new Error(`${version} was already published by run ${runId}. A 404 from npm means its scan is not over: re-run that run's failed availability check, never publish again`);
		}
		throw new Error(`${version} is abandoned: run ${runId} ended with ${targets.map((target, index) => `${target} ${ended[index]}`).join(", ")}. Set candidate.version to the next patch version`);
	}
}

const githubApi = (repo) => (path, ...args) => execFileSync("gh", ["api", `repos/${repo}/${path}`, ...args], { encoding: "utf8" });

/** The earlier shell-release jobs of `version`: every live one uploads `senpi-shell-packed-<version>` before it publishes. */
function readAttempts(version, api, { GITHUB_RUN_ID: thisRun, GITHUB_RUN_ATTEMPT: thisAttempt }) {
	const { artifacts } = JSON.parse(api(`actions/artifacts?name=senpi-shell-packed-${version}&per_page=100`));
	const runIds = [...new Set(artifacts.map(({ workflow_run: run }) => run.id))];
	return runIds.flatMap((runId) => {
		// Any workflow, a fork's pull request included, can upload an artifact of this name.
		const run = JSON.parse(api(`actions/runs/${runId}`));
		if (run.path !== PUBLISH_WORKFLOW || run.head_branch !== "main") return [];
		const { jobs } = JSON.parse(api(`actions/runs/${runId}/jobs?filter=all&per_page=100`));
		const isThisJob = (job) => String(job.run_id) === thisRun && String(job.run_attempt) === thisAttempt;
		return jobs.filter((job) => job.name === "Bundled shell release" && !isThisJob(job));
	});
}

function readRunFacts(runId, api, { GITHUB_SHA: dispatched }) {
	const run = JSON.parse(api(`actions/runs/${runId}`));
	return {
		run,
		jobs: JSON.parse(api(`actions/runs/${runId}/jobs?per_page=100`)).jobs,
		relation: api(`compare/${run.head_sha}...${dispatched}`, "--jq", ".status").trim(),
		testedPin: JSON.parse(api(`contents/native/shell/pin.json?ref=${run.head_sha}`, "-H", "Accept: application/vnd.github.raw+json")),
	};
}

function main(argv, env) {
	const runId = argv[0] === "--run" ? argv[1] : undefined;
	if (!/^\d+$/.test(runId ?? "")) throw new Error("usage: node scripts/shell-release-guard.mjs --run <shell-prebuild run id>");
	assertShellDispatch({ env, inputs: JSON.parse(env.DISPATCH_INPUTS) });
	const pin = readShellPin();
	const api = githubApi(env.GITHUB_REPOSITORY);
	assertTestedRun({ ...readRunFacts(runId, api, env), pin });
	const { version } = pin.candidate;
	const targets = targetsOf(pin.candidate);
	assertNeverAttempted({ version, targets, attempts: readAttempts(version, api, env) });
	assertUnpublished({ version, targets, view: queryNpmRegistry });
	console.log(`run ${runId} tested ${pin.candidate.commit} (${pin.candidate.tag}); ${version} may be published from it`);
}

if (isMainScript(import.meta.url)) {
	try {
		main(process.argv.slice(2), process.env);
	} catch (error) {
		console.error(`::error::${error.message}`);
		process.exitCode = 1;
	}
}
