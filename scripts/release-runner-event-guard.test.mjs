import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { runnerFor } from "./workflow-text.test-support.mjs";

const workflow = (file) => parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));

describe("release runner and event guard", () => {
	const release = workflow("publish-npm.yml");
	const { release: publisher, "native-prebuilds": prebuilds, ...others } = release.jobs;
	const native = workflow("native-prebuilds.yml");
	const dispatch = { event_name: "workflow_dispatch", workflow: release.name };

	it("accepts only workflow_dispatch and keeps npm trusted publishing on GitHub with OIDC", () => {
		assert.deepEqual(Object.keys(release.on), ["workflow_dispatch"]);
		assert.equal(release.on.workflow_dispatch.inputs["publish-only"].type, "boolean");
		assert.equal((publisher.permissions ?? release.permissions)["id-token"], "write");
		for (const publishOnly of [true, false]) {
			const context = { github: dispatch, inputs: { "publish-only": publishOnly } };
			assert.equal(runnerFor(publisher, context), publishOnly ? "ubuntu-latest" : "instabox-large");
		}
	});

	it("keeps every other release job on dedicated runners", () => {
		assert.equal(prebuilds.uses, "./.github/workflows/native-prebuilds.yml");
		assert.deepEqual(Object.fromEntries(Object.entries(others).map(([name, other]) => [name, other["runs-on"]])), {
			"require-version": "instabox-small",
			preflight: "instabox-small",
			"forced-rest": "instabox-large",
			"forced-shard": "instabox-large",
			"finalize-github-release": "instabox-small",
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
