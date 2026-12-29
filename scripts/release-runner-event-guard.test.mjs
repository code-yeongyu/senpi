import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { evaluateExpression, RUNNER_CONTEXTS, runnerFor } from "./workflow-text.test-support.mjs";

const workflow = (file) => parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));

// The finalizer reads the result of "release" as the npm outcome. "shell-release" publishes only the bundled Windows
// shell packages, in a dispatch that starts no release job (senpi#9103). No other job may mint an OIDC token.
const PUBLISHERS = ["release", "shell-release"];
function checkPublishBoundary({ permissions, jobs }) {
	assert.equal(permissions?.["id-token"], undefined, "workflow-wide OIDC");
	assert.notEqual(permissions, "write-all");
	const writers = Object.entries(jobs)
		.filter(([, job]) => job.permissions === "write-all" || job.permissions?.["id-token"] === "write")
		.map(([name]) => name);
	assert.deepEqual(writers, PUBLISHERS, "only the publishers may mint an OIDC token");
	for (const name of PUBLISHERS) {
		assert.equal(jobs[name]["runs-on"], "ubuntu-latest", "npm requires GitHub-hosted runners");
		assert.deepEqual(jobs[name].permissions, { actions: "read", contents: "read", "id-token": "write" });
	}
	assert.equal(jobs.stamp["runs-on"], "ubuntu-latest", "stamp requires a fresh GitHub-hosted runner");
	assert.deepEqual(jobs.stamp.permissions, { actions: "read", checks: "read", contents: "read" });
}

describe("release runner and event guard", () => {
	const release = workflow("publish-npm.yml");
	const { release: publisher, "native-prebuilds": prebuilds, ...others } = release.jobs;
	const native = workflow("native-prebuilds.yml");
	const dispatch = { event_name: "workflow_dispatch", workflow: release.name };

	it("accepts only workflow_dispatch and keeps npm trusted publishing on GitHub with OIDC", () => {
		assert.deepEqual(Object.keys(release.on), ["workflow_dispatch"]);
		assert.equal(release.on.workflow_dispatch.inputs["publish-only"].type, "boolean");
		checkPublishBoundary(release);
		// senpi#7894: pack builds the tarballs; release only verifies and publishes them.
		assert.deepEqual(publisher.needs, ["native-prebuilds", "pack"]);
		// A command line that names --dry-run itself never publishes; the stamp job's dry-run proof is the only one.
		const runsIn = (pattern) => Object.entries(release.jobs)
			.filter(([, job]) => job.steps?.some((step) => pattern.test(step.run ?? "")))
			.map(([name]) => name);
		assert.deepEqual(runsIn(/^(?!.*--dry-run).*(scripts\/publish-tarballs\.mjs|npm publish)/m), PUBLISHERS);
		assert.deepEqual(runsIn(/scripts\/publish\.mjs --pack-dir=/), ["pack", "stamp"]);
		const proof = release.jobs.stamp.steps.find(({ name }) => name === "Pack and verify the npm tarballs (dry run)");
		assert.equal(proof.if, "inputs.publish-only != true && inputs.dry_run == true");
		assert.match(proof.run, /\n *node scripts\/publish-tarballs\.mjs [^\n]* --dry-run\n/);
		for (const publishOnly of [true, false]) {
			for (const ready of ["true", ""]) {
				for (const packed of ["success", "failure", "skipped"]) {
					const context = {
						inputs: { "publish-only": publishOnly },
						needs: {
							"native-prebuilds": { outputs: { ready } },
							pack: { result: packed },
							preflight: { result: "success" },
							"push-credential": { result: "success" },
						},
					};
					assert.equal(evaluateExpression(release.jobs.pack.if.slice(3, -2), context), publishOnly && ready === "true");
					assert.equal(evaluateExpression(publisher.if.slice(3, -2), context), publishOnly && ready === "true" && packed === "success");
					assert.equal(evaluateExpression(release.jobs.stamp.if.slice(3, -2), context), !publishOnly);
				}
			}
		}
	});

	it("rejects a runner swap or an OIDC permission change on either job", () => {
		for (const name of PUBLISHERS) {
			const moved = structuredClone(release);
			moved.jobs[name]["runs-on"] = "instabox-large";
			assert.throws(() => checkPublishBoundary(moved), /npm requires GitHub-hosted runners/);
			const missing = structuredClone(release);
			delete missing.jobs[name].permissions["id-token"];
			assert.throws(() => checkPublishBoundary(missing), /only the publishers may mint/);
		}
		const movedStamp = structuredClone(release);
		movedStamp.jobs.stamp["runs-on"] = "instabox-large";
		assert.throws(() => checkPublishBoundary(movedStamp), /stamp requires a fresh GitHub-hosted runner/);
		const elevated = structuredClone(release);
		elevated.jobs.stamp.permissions["id-token"] = "write";
		assert.throws(() => checkPublishBoundary(elevated), /only the publishers may mint/);
	});

	it("keeps every other release job on GitHub-hosted Ubuntu", () => {
		assert.equal(prebuilds.uses, "./.github/workflows/native-prebuilds.yml");
		assert.deepEqual(Object.fromEntries(Object.entries(others).map(([name, other]) => [name, other["runs-on"]])), {
			"require-version": "ubuntu-latest",
			pack: "ubuntu-latest",
			stamp: "ubuntu-latest",
			"push-release": "ubuntu-latest",
			"push-credential": "ubuntu-latest",
			"shell-release": "ubuntu-latest",
			"shell-verify": "ubuntu-latest",
			preflight: "ubuntu-latest",
			"forced-rest": "ubuntu-latest",
			"forced-shard": "ubuntu-latest",
			"finalize-github-release": "ubuntu-latest",
			"verify-npm-readback": "ubuntu-latest",
		});
	});

	it("runs Build Binaries' release jobs on GitHub-hosted Ubuntu, starts it only from a v* tag or a dispatch, and mints no OIDC token", () => {
		const binaries = workflow("build-binaries.yml");
		assert.deepEqual(Object.keys(binaries.on).sort(), ["push", "workflow_dispatch"]);
		assert.deepEqual(binaries.on.push, { tags: ["v*"] });
		assert.deepEqual(binaries.permissions, {});
		for (const [name, job] of Object.entries(binaries.jobs)) {
			assert.notEqual(job.permissions, "write-all", name);
			assert.equal(job.permissions?.["id-token"], undefined, name);
		}
		const released = ["build", "stage-github-release", "publish-npm", "finalize-release"];
		assert.deepEqual(Object.fromEntries(released.map((name) => [name, binaries.jobs[name]["runs-on"]])), {
			build: "ubuntu-latest",
			"stage-github-release": "ubuntu-latest",
			"publish-npm": "ubuntu-latest",
			"finalize-release": "ubuntu-latest",
		});
	});

	it("keeps fork PRs hosted even with the Release name and a runner label supplied by the PR", () => {
		const github = { ...RUNNER_CONTEXTS["fork pull request"], workflow: release.name };
		const matrix = { linux: true, runner: "instabox-large" };
		for (const [name, job] of Object.entries(native.jobs)) {
			if (name === "linux-native") continue;
			assert.equal(runnerFor(job, { github, matrix }), "ubuntu-latest", name);
		}
	});

	// It needs a machine of each architecture. The releases that call this workflow never start it.
	it("runs the Linux native tests on GitHub-hosted Ubuntu of both architectures, and in no release", () => {
		const job = native.jobs["linux-native"];
		assert.deepEqual(job.strategy.matrix, { os: ["ubuntu-latest", "ubuntu-24.04-arm"] });
		assert.equal(job["runs-on"], "${{ matrix.os }}");
		const runs = (github, build = "success") =>
			evaluateExpression(job.if.trim().slice(3, -2), { github, needs: { plan: { result: "success" }, build: { result: build } } });
		// A failed macOS or Windows row says nothing about the Linux files.
		for (const build of ["success", "skipped", "failure"]) {
			assert.equal(runs(RUNNER_CONTEXTS["fork pull request"], build), true, build);
			assert.equal(runs({ ...RUNNER_CONTEXTS.push, ref: "refs/heads/main" }, build), true, build);
		}
		assert.equal(runs(RUNNER_CONTEXTS["fork pull request"], "cancelled"), false);
		assert.equal(runs({ ...RUNNER_CONTEXTS.push, ref: "refs/tags/v1" }), false, "Build Binaries");
		assert.equal(runs(RUNNER_CONTEXTS.workflow_dispatch), false, "Release");
	});

	// The release path never waits for InstaBox; macOS and Windows rows keep their own runner.
	it("builds the Linux native prebuilds of every run on GitHub-hosted Ubuntu", () => {
		const targets = JSON.parse(readFileSync(new URL("./native-prebuild-targets.json", import.meta.url), "utf8"));
		const callers = [release.name, workflow("build-binaries.yml").name, native.name];
		for (const [label, context] of Object.entries(RUNNER_CONTEXTS)) {
			const trusted = label !== "fork pull request";
			for (const caller of callers) {
				const github = { ...context, workflow: caller };
				for (const [name, job] of Object.entries(native.jobs)) {
					if (name === "build" || name === "linux-native") continue;
					assert.equal(runnerFor(job, { github }), "ubuntu-latest", `${name} ${label} ${caller}`);
				}
				for (const matrix of targets) {
					const expected = !trusted || matrix.node_platform === "linux" ? "ubuntu-latest" : matrix.runner;
					assert.equal(runnerFor(native.jobs.build, { github, matrix }), expected, `${matrix.artifact} ${label} ${caller}`);
				}
			}
		}
	});

	it("smoke-tests each platform on its own hosted runner", () => {
		const smoke = workflow("build-binaries.yml").jobs["smoke-test-binaries"];
		assert.deepEqual(smoke.strategy.matrix.runner, ["ubuntu-latest", "macos-latest", "windows-latest"]);
		const resolved = Object.fromEntries(smoke.strategy.matrix.runner.map((runner) => [runner, runnerFor(smoke, { matrix: { runner } })]));
		assert.deepEqual(resolved, { "ubuntu-latest": "ubuntu-latest", "macos-latest": "macos-latest", "windows-latest": "windows-latest" });
	});
});
