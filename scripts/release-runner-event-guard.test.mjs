import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { evaluateExpression, REPOSITORY, RUNNER_CONTEXTS, runnerFor } from "./workflow-text.test-support.mjs";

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
	assert.equal(runnerFor(jobs.stamp, {}), "ubuntu-latest", "stamp defaults to GitHub-hosted without the selector");
	assert.deepEqual(jobs.stamp.permissions, { actions: "read", checks: "read", contents: "read" });
}

describe("release runner and event guard", () => {
	const release = workflow("publish-npm.yml");
	const { release: publisher, "native-prebuilds": prebuilds, ...others } = release.jobs;
	const native = workflow("native-prebuilds.yml");
	const dispatch = { ...RUNNER_CONTEXTS.workflow_dispatch, workflow: release.name };
	const selected = { github: dispatch, inputs: { release_pool: "instabox" }, needs: { pool: { outputs: { pool: "instabox" } } } };

	it("accepts only workflow_dispatch and keeps npm trusted publishing on GitHub with OIDC", () => {
		assert.deepEqual(Object.keys(release.on), ["workflow_dispatch"]);
		assert.equal(release.on.workflow_dispatch.inputs["publish-only"].type, "boolean");
		checkPublishBoundary(release);
		// senpi#7894: pack builds the tarballs; release only verifies and publishes them.
		assert.deepEqual(publisher.needs, ["native-prebuilds", "pack"]);
		// A command line that names --dry-run itself never publishes; both rehearsals specify it literally.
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

	it("exercises the publisher's handoff on a branch without OIDC, a push or a registry write", () => {
		const { rehearse, pack } = release.jobs;
		const inputs = { version: "2026.12.29", "publish-only": true, dry_run: true, shell_run_id: "" };
		const context = {
			inputs, github: { ref: "refs/heads/topic" },
			needs: { "native-prebuilds": { outputs: { ready: "true" } }, pack: { result: "success" } },
		};
		assert.equal(evaluateExpression(pack.steps[0].if, context), false);
		assert.equal(evaluateExpression(rehearse.if.slice(3, -2), context), true);
		for (const name of [...PUBLISHERS, "push-release", "push-credential", "finalize-github-release"]) {
			assert.equal(evaluateExpression(release.jobs[name].if.slice(3, -2), context), false, name);
		}
		assert.deepEqual(rehearse.permissions, { actions: "read", contents: "read" });
		assert.deepEqual(rehearse.steps.slice(0, 3), publisher.steps.filter(({ uses }) => uses));
		const verify = rehearse.steps.at(-1);
		assert.equal(verify.env.MANIFEST_SHA256, "${{ needs.pack.outputs.manifest_sha256 }}");
		assert.equal(verify.env.npm_config_dry_run, "true");
		assert.match(verify.run, /node scripts\/publish-tarballs\.mjs --dry-run /);
		inputs.dry_run = false;
		assert.equal(evaluateExpression(pack.steps[0].if, context), true);
		assert.equal(evaluateExpression(rehearse.if.slice(3, -2), context), false);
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
		assert.throws(() => checkPublishBoundary(movedStamp), /stamp defaults to GitHub-hosted/);
		const elevated = structuredClone(release);
		elevated.jobs.stamp.permissions["id-token"] = "write";
		assert.throws(() => checkPublishBoundary(elevated), /only the publishers may mint/);
	});

	it("selects only release compute and defaults to hosted without a decision", () => {
		assert.equal(prebuilds.uses, "./.github/workflows/native-prebuilds.yml");
		assert.equal(others.pool.uses, "./.github/workflows/release-pool.yml");
		assert.equal(prebuilds.with.release_pool, "${{ needs.require-version.outputs.pool }}");
		assert.equal(others["require-version"].outputs.pool, "${{ needs.pool.outputs.pool }}");
		const expected = {
			"require-version": "instabox-small",
			pack: "instabox-large",
			stamp: "instabox-large",
			"push-release": "ubuntu-latest",
			"push-credential": "ubuntu-latest",
			"shell-pack": "instabox-large",
			"shell-release": "ubuntu-latest",
			"shell-verify": "instabox-small",
			preflight: "instabox-small",
			"forced-rest": "instabox-large",
			"forced-shard": "instabox-large",
			"finalize-github-release": "ubuntu-latest",
			"verify-npm-readback": "instabox-small",
			rehearse: "ubuntu-latest",
		};
		assert.deepEqual(Object.keys(others).sort(), ["pool", ...Object.keys(expected)].sort());
		for (const [name, label] of Object.entries(expected)) {
			const job = others[name];
			assert.equal(runnerFor(job, selected), label, name);
			assert.equal(runnerFor(job, {}), "ubuntu-latest", name);
			if (label.startsWith("instabox-")) assert.ok([job.needs].flat().includes("pool"), name);
		}
	});

	it("keeps Build Binaries write access on GitHub, starts it only from a v* tag or a dispatch, and mints no OIDC token", () => {
		const binaries = workflow("build-binaries.yml");
		assert.deepEqual(Object.keys(binaries.on).sort(), ["push", "workflow_dispatch"]);
		assert.deepEqual(binaries.on.push, { tags: ["v*"] });
		assert.deepEqual(binaries.permissions, {});
		for (const [name, job] of Object.entries(binaries.jobs)) {
			assert.notEqual(job.permissions, "write-all", name);
			assert.equal(job.permissions?.["id-token"], undefined, name);
		}
		assert.equal(binaries.jobs.pool.uses, "./.github/workflows/release-pool.yml");
		assert.equal(binaries.jobs["native-prebuilds"].with.release_pool, "${{ needs.pool.outputs.pool }}");
		assert.equal(runnerFor(binaries.jobs.build, selected), "instabox-large");
		assert.equal(runnerFor(binaries.jobs.build, {}), "ubuntu-latest");
		const released = [ "stage-github-release", "publish-npm", "finalize-release"];
		assert.deepEqual(Object.fromEntries(released.map((name) => [name, binaries.jobs[name]["runs-on"]])), {
			"stage-github-release": "ubuntu-latest",
			"publish-npm": "ubuntu-latest",
			"finalize-release": "ubuntu-latest",
		});
	});

	it("keeps PRs hosted even with a release name, paid input and forged matrix row", () => {
		for (const event of ["same-repository pull request", "fork pull request"]) {
			for (const linux of [true, false]) {
				const github = { ...RUNNER_CONTEXTS[event], workflow: release.name };
				const matrix = { linux, runner: "instabox-large" };
				for (const [name, job] of Object.entries(native.jobs)) {
					assert.equal(runnerFor(job, { ...selected, github, matrix }), "ubuntu-latest", name);
				}
			}
		}
	});

	it("routes native Linux work only on release calls in the owning repository", () => {
		const targets = JSON.parse(readFileSync(new URL("./native-prebuild-targets.json", import.meta.url), "utf8"));
		for (const [label, context] of Object.entries({ ...RUNNER_CONTEXTS, tag: { ...RUNNER_CONTEXTS.push, ref_type: "tag" } })) {
			for (const caller of [release.name, workflow("build-binaries.yml").name, native.name]) {
				for (const repository of [REPOSITORY, "fork/senpi"]) {
					const github = { ...context, workflow: caller, repository };
					const paid = repository === REPOSITORY && ((caller !== native.name && label === "workflow_dispatch") || (caller === "Build Binaries" && label === "tag"));
					for (const [name, job] of Object.entries(native.jobs)) {
						if (name === "build") continue;
						assert.equal(runnerFor(job, { ...selected, github }), paid ? "instabox-small" : "ubuntu-latest", `${name} ${label} ${caller}`);
					}
					for (const matrix of targets) {
						const expected = github.event.pull_request?.head.repo.full_name && github.event.pull_request.head.repo.full_name !== repository
							? "ubuntu-latest" : paid && matrix.linux ? "instabox-large" : matrix.runner;
						assert.equal(runnerFor(native.jobs.build, { ...selected, github, matrix }), expected, `${matrix.artifact} ${label} ${caller}`);
						assert.ok(!runnerFor(native.jobs.build, { github, matrix }).startsWith("instabox-"));
					}
				}
			}
		}
	});

	it("smoke-tests each platform on its own hosted runner", () => {
		const smoke = workflow("build-binaries.yml").jobs["smoke-test-binaries"];
		assert.deepEqual(smoke.strategy.matrix.runner, ["ubuntu-latest", "macos-latest", "windows-latest"]);
		const resolved = Object.fromEntries(smoke.strategy.matrix.runner.map((runner) => [runner, runnerFor(smoke, { matrix: { runner } })]));
		assert.equal(runnerFor(smoke, { ...selected, matrix: { runner: "ubuntu-latest" } }), "instabox-small");
		assert.deepEqual(resolved, { "ubuntu-latest": "ubuntu-latest", "macos-latest": "macos-latest", "windows-latest": "windows-latest" });
	});
});

// senpi#10065: cancel-in-progress=false still lets a new pending run replace
// the previous pending run. Exercise the caller and its reusable workflow.
it("isolates rehearsals and probes without changing the live release queues", () => {
	const publish = workflow("publish-npm.yml");
	const binaries = workflow("build-binaries.yml");
	const native = workflow("native-prebuilds.yml");
	const tag = "v2026.12.30";
	const sha = "a".repeat(40);
	const group = (file, { caller = file, runId = "42", event = "workflow_dispatch", inputs = {} } = {}) => {
		const github = {
			event_name: event, workflow: caller.name, run_id: runId, sha,
			ref_name: tag, ref: event === "pull_request" ? "refs/pull/1/merge" : `refs/tags/${tag}`,
			event: { inputs: Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, String(v)])) },
		};
		if (file === native && caller !== native) {
			const passed = caller.jobs["native-prebuilds"].with.dry_run;
			inputs = { dry_run: evaluateExpression(passed.slice(3, -2), { github, inputs }) };
		}
		return file.concurrency.group.replace(/\$\{\{ (.*?) \}\}/g, (_, expr) => evaluateExpression(expr, { github, inputs }));
	};
	for (const file of [publish, binaries]) assert.equal(file.concurrency["cancel-in-progress"], false);
	for (const inputs of [{}, { "publish-only": true }, { shell_run_id: "7" }, { hotfix_prs: "10" }]) {
		assert.equal(group(publish, { inputs }), "release");
		assert.notEqual(group(publish, { inputs: { ...inputs, dry_run: true } }), "release");
	}
	const live = `build-binaries-${tag}`;
	assert.equal(group(binaries, { event: "push" }), live);
	assert.equal(group(binaries, { inputs: { tag, dry_run: false } }), live);
	const dry = { tag, dry_run: true };
	const probe = { ...dry, probe_only: true };
	const keys = [live, "release", group(publish, { inputs: dry }), group(binaries, { inputs: dry }),
		group(binaries, { inputs: probe }), group(binaries, { inputs: probe, runId: "43" })];
	assert.equal(new Set(keys).size, keys.length);
	for (const caller of [publish, binaries]) {
		const queue = `native-prebuilds-${caller.name}-${sha}`;
		assert.equal(group(native, { caller, inputs: { dry_run: false } }), queue);
		assert.notEqual(group(native, { caller, inputs: dry }), queue);
	}
	assert.equal(group(native, { event: "pull_request" }), "native-prebuilds-Native Prebuilds-refs/pull/1/merge");
});
