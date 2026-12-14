import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { evaluateExpression, runnerFor } from "./workflow-text.test-support.mjs";

const workflow = (file) => parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));

// The finalizer reads the result of "release" as the npm outcome. No other job may mint an OIDC token.
function checkPublishBoundary({ permissions, jobs }) {
	assert.equal(permissions?.["id-token"], undefined, "workflow-wide OIDC");
	assert.notEqual(permissions, "write-all");
	const writers = Object.entries(jobs)
		.filter(([, job]) => job.permissions === "write-all" || job.permissions?.["id-token"] === "write")
		.map(([name]) => name);
	assert.deepEqual(writers, ["release"], "only release may mint an OIDC token");
	assert.equal(jobs.release["runs-on"], "ubuntu-latest", "npm requires GitHub-hosted runners");
	assert.deepEqual(jobs.release.permissions, { actions: "read", contents: "read", "id-token": "write" });
	assert.equal(jobs.stamp["runs-on"], "instabox-large", "stamp requires a dedicated runner");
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
		assert.equal(publisher.needs, "native-prebuilds");
		const publishers = Object.entries(release.jobs).filter(([, job]) =>
			job.steps?.some((step) => /scripts\/publish\.mjs|npm publish/.test(step.run ?? "")));
		assert.deepEqual(publishers.map(([name]) => name), ["release"]);
		for (const publishOnly of [true, false]) {
			for (const ready of ["true", ""]) {
				const context = {
					inputs: { "publish-only": publishOnly },
					needs: { "native-prebuilds": { outputs: { ready } }, preflight: { result: "success" } },
				};
				assert.equal(evaluateExpression(publisher.if.slice(3, -2), context), publishOnly && ready === "true");
				assert.equal(evaluateExpression(release.jobs.stamp.if.slice(3, -2), context), !publishOnly);
			}
		}
	});

	it("rejects a runner swap or an OIDC permission change on either job", () => {
		const moved = structuredClone(release);
		moved.jobs.release["runs-on"] = "instabox-large";
		assert.throws(() => checkPublishBoundary(moved), /npm requires GitHub-hosted runners/);
		const hostedStamp = structuredClone(release);
		hostedStamp.jobs.stamp["runs-on"] = "ubuntu-latest";
		assert.throws(() => checkPublishBoundary(hostedStamp), /stamp requires a dedicated runner/);
		const missing = structuredClone(release);
		delete missing.jobs.release.permissions["id-token"];
		assert.throws(() => checkPublishBoundary(missing), /only release may mint/);
		const elevated = structuredClone(release);
		elevated.jobs.stamp.permissions["id-token"] = "write";
		assert.throws(() => checkPublishBoundary(elevated), /only release may mint/);
	});

	it("keeps every other release job on dedicated runners", () => {
		assert.equal(prebuilds.uses, "./.github/workflows/native-prebuilds.yml");
		assert.deepEqual(Object.fromEntries(Object.entries(others).map(([name, other]) => [name, other["runs-on"]])), {
			"require-version": "instabox-small",
			stamp: "instabox-large",
			preflight: "instabox-small",
			"forced-rest": "instabox-large",
			"forced-shard": "instabox-large",
			"finalize-github-release": "instabox-small",
		});
	});

	it("runs Build Binaries' release jobs on dedicated runners, starts it only from a v* tag or a dispatch, and mints no OIDC token", () => {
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
			build: "instabox-large",
			"stage-github-release": "instabox-small",
			"publish-npm": "instabox-small",
			"finalize-release": "instabox-small",
		});
	});

	it("keeps fork PRs hosted even with the Release name and a runner label supplied by the PR", () => {
		const github = { ...dispatch, event_name: "pull_request", event: { pull_request: { head: { repo: { fork: true } } } } };
		const matrix = { linux: true, runner: "instabox-large" };
		for (const [name, job] of Object.entries(native.jobs)) {
			assert.equal(runnerFor(job, { github, matrix }), "ubuntu-latest", name);
		}
	});

	it("routes only Linux native prebuilds called by Release to InstaBox", () => {
		const hosted = { linux: "ubuntu-latest", win32: "windows-latest", darwin: "macos-latest" };
		const targets = JSON.parse(readFileSync(new URL("./native-prebuild-targets.json", import.meta.url), "utf8"));
		for (const github of [
			dispatch,
			{ ...dispatch, event_name: "push" },
			{ ...dispatch, workflow: native.name },
			{ ...dispatch, workflow: workflow("build-binaries.yml").name },
		]) {
			const dedicated = github === dispatch;
			for (const [name, job] of Object.entries(native.jobs)) {
				if (name === "build") continue;
				assert.equal(runnerFor(job, { github }), dedicated ? "instabox-small" : "ubuntu-latest", name);
			}
			for (const matrix of targets) {
				const expected = dedicated && matrix.node_platform === "linux" ? "instabox-large" : hosted[matrix.node_platform];
				assert.equal(runnerFor(native.jobs.build, { github, matrix }), expected, matrix.artifact);
			}
		}
	});
});
