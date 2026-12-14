#!/usr/bin/env node
// senpi#6642: with force_tests the release's suite runs as matrix jobs in publish-npm.yml (coding-agent shards 1..N,
// rest) on the commit the first-minute preflight resolved, and the stamp job is gated on all of them. Release and publish
// identity contract: npm trusted publishing binds this workflow file and its release job.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FORCED_SHARD_JOBS } from "./release-forced-test-suite.mjs";
import { evaluateExpression, isTruthy, jobExpression, jobStep, jobSteps, workflowJob } from "./workflow-text.test-support.mjs";

const workflow = readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8");
const MATRIX_JOBS = ["preflight", "forced-rest", "forced-shard"];
const TESTED_JOBS = ["forced-rest", "forced-shard"];
const SHARED_SETUP = [
	"Check out the tested commit",
	"Setup Node.js",
	"Setup Bun",
	"Assert bun 1.4 toolchain",
	"Install dependencies",
	"Provision ripgrep and fd",
	"Build all workspaces (so husky pre-commit type check resolves)",
	"Reset auto-generated and npm-install drift files (not part of release diff)",
	"Setup Rust",
	"Cache Rust",
	"Build native grep addon",
];
const PREFLIGHT_SETUP = ["Setup Node.js"];

/** The shard indices of the forced-shard matrix, read from a workflow's text. */
function shardMatrix(text) {
	const list = workflowJob(text, "forced-shard").match(/\n {8}shard: \[([^\]]*)\]\n/)?.[1];
	assert.ok(list, "expected a shard matrix list");
	return list.split(",").map((entry) => Number(entry.trim()));
}

const assertExactShards = (text) =>
	assert.deepEqual(shardMatrix(text), Array.from({ length: FORCED_SHARD_JOBS }, (_, index) => index + 1));

describe("forced-suite matrix jobs (senpi#6642)", () => {
	it("runs coding-agent shards exactly 1..N, N the suite script's FORCED_SHARD_JOBS, each passing its index", () => {
		assertExactShards(workflow);
		const job = workflowJob(workflow, "forced-shard");
		assert.match(job, /--part "\$\{\{ matrix\.shard \}\}"/);
		assert.match(workflowJob(workflow, "forced-rest"), /--part rest/);
	});

	it("turns red when a shard index is dropped from the matrix", () => {
		const dropped = workflow.replace(/(\n {8}shard: \[[^\]]*), \d+\]/, "$1]");
		assert.notEqual(dropped, workflow);
		assert.throws(() => assertExactShards(dropped));
	});

	it("checks out the preflight job's base_sha in every shard job and the stamp job, never github.sha or the dispatched ref", () => {
		for (const name of TESTED_JOBS) {
			const job = workflowJob(workflow, name);
			assert.doesNotMatch(job, /github\.sha|github\.ref|inputs\.sha/, `${name} reads the dispatched commit`);
			assert.match(jobStep(job, "Checkout"), /ref: \$\{\{ needs\.preflight\.outputs\.base_sha \}\}/);
		}
		for (const name of [...TESTED_JOBS, "stamp"]) {
			const step = jobStep(workflowJob(workflow, name), "Check out the tested commit");
			assert.match(step, /TESTED_SHA: \$\{\{ needs\.preflight\.outputs\.base_sha \}\}/);
			assert.match(step, /git checkout -B main "\$TESTED_SHA"/);
		}
		const release = workflowJob(workflow, "stamp");
		assert.ok(
			release.indexOf("- name: Check out the tested commit") < release.indexOf("- name: Install dependencies"),
			"the stamp job installs and builds the tested commit",
		);
		const run = jobStep(release, "Run release");
		assert.match(run, /TESTED_SHA: \$\{\{ needs\.preflight\.outputs\.base_sha \}\}/);
		assert.match(run, /--sha "\$TESTED_SHA" --shard-results "\$FORCED_SUITE_RESULTS"/);
		assert.doesNotMatch(run, /--force-tests/);
	});

	it("the tested-commit step names the checked-out base commit main and refuses a commit it does not have", () => {
		const script = jobStep(workflowJob(workflow, "forced-shard"), "Check out the tested commit")
			.match(/run: \|\n([\s\S]*)/)?.[1]
			.replace(/^ {10}/gm, "");
		assert.ok(script, "expected the step script");
		const root = mkdtempSync(join(tmpdir(), "tested-checkout-"));
		const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		try {
			const source = join(root, "source");
			mkdirSync(source);
			git(source, "init", "-q", "-b", "main");
			writeFileSync(join(source, "f"), "base");
			git(source, "add", "f");
			git(source, "-c", "user.name=t", "-c", "user.email=t@e", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
			const base = git(source, "rev-parse", "HEAD");
			const checkout = (name, testedSha) => {
				const clone = join(root, name);
				git(root, "clone", "-q", "--depth", "1", `file://${source}`, clone);
				git(clone, "checkout", "-q", "--detach", "HEAD");
				const result = spawnSync("bash", ["-c", script], { cwd: clone, env: { PATH: process.env.PATH, TESTED_SHA: testedSha }, encoding: "utf8" });
				return { result, head: git(clone, "rev-parse", "HEAD"), branch: git(clone, "branch", "--show-current") };
			};
			const landed = checkout("landed", base);
			assert.equal(landed.result.status, 0, landed.result.stderr);
			assert.deepEqual([landed.head, landed.branch], [base, "main"]);
			const missing = checkout("missing", "e".repeat(40));
			assert.notEqual(missing.result.status, 0, "a commit the checkout does not have was checked out");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("gates the stamp job on the preflight outside publish-only, and on rest and every shard only when force_tests is set", () => {
		const condition = jobExpression(workflowJob(workflow, "stamp"), "if");
		const runs = ({ publishOnly = false, forceTests = false, preflight = "success", credential = "success", rest = "skipped", shard = "skipped" }) =>
			isTruthy(
				evaluateExpression(condition, {
					inputs: { "publish-only": publishOnly, force_tests: forceTests },
					needs: {
						preflight: { result: preflight, outputs: {} },
						"push-credential": { result: credential, outputs: {} },
						"forced-rest": { result: rest, outputs: {} },
						"forced-shard": { result: shard, outputs: {} },
					},
				}),
			);
		assert.equal(runs({}), true, "a release without force_tests must still run with the matrix skipped");
		for (const result of ["failure", "cancelled", "skipped"]) {
			assert.equal(runs({ preflight: result }), false, `the release ran with preflight ${result}`);
			assert.equal(runs({ credential: result }), false, `the release ran with the push credential check ${result}`);
		}
		assert.equal(runs({ publishOnly: true }), false);
		assert.equal(runs({ publishOnly: true, forceTests: true, rest: "success", shard: "success" }), false);
		const green = { forceTests: true, rest: "success", shard: "success" };
		assert.equal(runs(green), true);
		for (const job of ["preflight", "rest", "shard"]) {
			for (const result of ["failure", "cancelled", "skipped"]) {
				assert.equal(runs({ ...green, [job]: result }), false, `the release ran with ${job} ${result}`);
			}
		}
		assert.match(workflowJob(workflow, "stamp"), /\n    needs: \[preflight, forced-rest, forced-shard, push-credential\]\n/);
		const jobRuns = (name, forceTests, publishOnly) =>
			isTruthy(evaluateExpression(jobExpression(workflowJob(workflow, name), "if"), { inputs: { force_tests: forceTests, "publish-only": publishOnly } }));
		assert.deepEqual(
			[jobRuns("preflight", true, false), jobRuns("preflight", false, false), jobRuns("preflight", true, true), jobRuns("preflight", false, true)],
			[true, true, false, false],
			"preflight runs for every dispatch but publish-only",
		);
		for (const name of TESTED_JOBS) {
			assert.deepEqual(
				[jobRuns(name, true, false), jobRuns(name, false, false), jobRuns(name, true, true), jobRuns(name, false, true)],
				[true, false, false, false],
				`${name} runs only for force_tests outside publish-only`,
			);
		}
	});

	it("keeps the publishing release job and its identity in publish-npm.yml", () => {
		assert.match(workflow, /^name: Release\n/);
		const publisher = workflowJob(workflow, "release");
		assert.match(publisher, /node scripts\/publish-tarballs\.mjs/);
		assert.doesNotMatch(publisher, /\n    environment:/, "the release job gained an environment trusted publishing does not expect");
		for (const name of [...MATRIX_JOBS, "push-release"]) assert.doesNotMatch(workflowJob(workflow, name), /scripts\/publish(-tarballs)?\.mjs|npm publish/);
		// The stamp job only packs and dry-runs (senpi#7894); it never publishes.
		assert.doesNotMatch(workflowJob(workflow, "stamp"), /npm publish|\n *node scripts\/publish\.mjs(?! --pack-dir=)|\n *node scripts\/publish-tarballs\.mjs(?![^\n]* --dry-run\n)/);
	});

	it("gives the matrix jobs and require-version read-only contents permission and no secrets", () => {
		for (const name of [...TESTED_JOBS, "require-version"]) {
			const job = workflowJob(workflow, name);
			assert.match(job, /\n    permissions:\n      contents: read\n(?! {6}\S)/, `${name} must have exactly contents: read`);
			assert.doesNotMatch(job, /id-token|: write|secrets\./, `${name} must not get write access or secrets`);
		}
	});

	it("gives the preflight read-only permissions and no secrets; only the credential job sees whether the push token is set, never its value", () => {
		const job = workflowJob(workflow, "preflight");
		assert.match(job, /\n    permissions:\n      actions: read\n      checks: read\n      contents: read\n      pull-requests: read\n(?! {6}\S)/);
		assert.doesNotMatch(job, /id-token|: write|secrets\./);
		const credential = workflowJob(workflow, "push-credential");
		assert.match(credential, /\n    permissions: \{\}\n/);
		assert.deepEqual(credential.match(/secrets\.[^}]*/g), ["secrets.UPSTREAM_AUTOMATION_TOKEN != '' "]);
	});

	it("runs every shard to the end (fail-fast false), at about 40 min each and 110 min end to end", () => {
		assert.match(workflowJob(workflow, "forced-shard"), /\n    strategy:\n      fail-fast: false\n/);
		const minutes = (name) => Number(workflowJob(workflow, name).match(/\n    timeout-minutes: (\d+)\n/)?.[1]);
		for (const name of TESTED_JOBS) {
			assert.ok(minutes(name) >= 35 && minutes(name) <= 45, `${name} timeout ${minutes(name)} is not about 40 min`);
		}
		const release = workflowJob(workflow, "stamp");
		const releaseMinutes = (inputs) => {
			const job = inputs["publish-only"] ? workflowJob(workflow, "pack") : release;
			return evaluateExpression(jobExpression(job, "timeout-minutes"), { inputs });
		};
		assert.equal(releaseMinutes({ force_tests: false, "publish-only": false }), 60, "the default release timeout changed");
		assert.equal(releaseMinutes({ force_tests: false, "publish-only": true }), 60, "the publish-only timeout changed");
		assert.equal(releaseMinutes({ force_tests: true, "publish-only": true }), 180, "the publish-only timeout changed");
		const total = minutes("preflight") + Math.max(...TESTED_JOBS.map(minutes)) + releaseMinutes({ force_tests: true, "publish-only": false });
		assert.ok(total <= 110, `a forced release can run ${total} min`);
	});

	it("sets up the shard, rest and preflight jobs from the stamp job's own step definitions (no drift)", () => {
		const release = workflowJob(workflow, "stamp");
		// Only the stamp VM disables cache writes. All other setup must still match.
		const releaseStep = (name) => jobStep(release, name)
			.replace("\n          no-cache: true", "")
			.replace("\n        with:\n          save-if: 'false'", "");
		for (const name of TESTED_JOBS) {
			const job = workflowJob(workflow, name);
			for (const step of SHARED_SETUP) assert.equal(jobStep(job, step), releaseStep(step), `${name}: ${step} drifted`);
			const order = jobSteps(job).map((step) => step.name).filter((step) => SHARED_SETUP.includes(step));
			assert.deepEqual(order, SHARED_SETUP, `${name} runs the shared setup out of order`);
		}
		const preflight = workflowJob(workflow, "preflight");
		for (const step of PREFLIGHT_SETUP) assert.equal(jobStep(preflight, step), releaseStep(step), `preflight: ${step} drifted`);
	});

	// Release-train ruling on senpi#6642: with force_tests the release takes its base only from preflight's base_sha
	// output, even when the dispatch named a sha; without force_tests the dispatched sha passes through as before.
	it("passes release.mjs preflight's base_sha as --sha under force_tests, and the dispatched sha otherwise", () => {
		const step = jobStep(workflowJob(workflow, "stamp"), "Run release");
		const script = step.match(/run: \|\n([\s\S]*)/)?.[1].replace(/^ {10}/gm, "");
		assert.ok(script, "expected the Run release script");
		const root = mkdtempSync(join(tmpdir(), "run-release-"));
		try {
			const bin = join(root, "bin");
			mkdirSync(bin);
			const calls = join(root, "npm-args.json");
			writeFileSync(join(bin, "npm"), `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)));\n`);
			writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 0\n");
			for (const name of ["npm", "git"]) chmodSync(join(bin, name), 0o755);
			const argsFor = ({ forceTests, releaseSha }) => {
				const rendered = script
					.replaceAll("${{ inputs.force_tests }}", String(forceTests))
					.replaceAll("${{ inputs.dry_run }}", "true");
				assert.doesNotMatch(rendered, /\$\{\{/, "unrendered expression in the Run release script");
				const result = spawnSync("bash", ["-c", rendered], {
					cwd: root,
					env: {
						PATH: `${bin}:${process.env.PATH}`,
						GH_TOKEN: "t",
						GITHUB_REPOSITORY: "o/r",
						RELEASE_SHA: releaseSha,
						RELEASE_VERSION: "2026.11.13",
						TESTED_SHA: "b".repeat(40),
						FORCED_SUITE_RESULTS: "/results",
					},
					encoding: "utf8",
				});
				assert.equal(result.status, 0, result.stderr);
				return JSON.parse(readFileSync(calls, "utf8"));
			};
			const shaArgs = (args) => args.flatMap((arg, index) => (arg === "--sha" ? [args[index + 1]] : []));
			for (const releaseSha of ["", "a".repeat(40)]) {
				const forced = argsFor({ forceTests: true, releaseSha });
				assert.deepEqual(shaArgs(forced), ["b".repeat(40)], `force_tests with inputs.sha=${releaseSha || "(empty)"}`);
				assert.deepEqual(forced.slice(forced.indexOf("--shard-results"), forced.indexOf("--shard-results") + 2), ["--shard-results", "/results"]);
			}
			assert.deepEqual(shaArgs(argsFor({ forceTests: false, releaseSha: "a".repeat(40) })), ["a".repeat(40)]);
			const plain = argsFor({ forceTests: false, releaseSha: "" });
			assert.deepEqual(shaArgs(plain), []);
			assert.equal(plain.includes("--shard-results"), false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	// Review finding 6 on senpi#6645: under force_tests the summary names the commit the matrix tested and the release
	// tags (preflight's base_sha); otherwise the dispatched sha input, else the run's commit.
	it("reports the tested commit in the workflow summary under force_tests", () => {
		const summary = jobStep(workflowJob(workflow, "stamp"), "Workflow summary");
		const expression = summary.match(/commit="\$\{\{ (.*) \}\}"/)?.[1];
		assert.ok(expression, "expected the summary's commit expression");
		const commit = (forceTests, testedSha, sha) =>
			evaluateExpression(expression, {
				inputs: { force_tests: forceTests, sha },
				needs: { preflight: { outputs: { base_sha: testedSha } } },
				github: { sha: "GITHUBSHA" },
			});
		assert.equal(commit(true, "TESTED", ""), "TESTED");
		assert.equal(commit(true, "TESTED", "PINNED"), "TESTED");
		assert.equal(commit(false, "", "PINNED"), "PINNED");
		assert.equal(commit(false, "", ""), "GITHUBSHA");
		assert.equal(commit(true, "", ""), "GITHUBSHA", "a failed preflight falls back to the run's commit");
	});
});
