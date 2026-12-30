// senpi#10065: the tagged binary run and pack must use the same complete native addon set.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { consumerWorkflow, mergeArtifacts, ptyBytes, releaseTargets, stageArtifact } from "./native-prebuild-staging.test-support.mjs";
import { checkNativeSource, nativeDigests } from "./release-native.mjs";
import { evaluateExpression } from "./workflow-text.test-support.mjs";

const binaries = parse(readFileSync(new URL("../.github/workflows/build-binaries.yml", import.meta.url), "utf8")).jobs;
const publish = parse(consumerWorkflow).jobs;
const evaluate = (value, context) => evaluateExpression(value.slice(3, -2), context);

test("only the specified tag push of Build Binaries in this repository may supply native files", () => {
	const env = { BUILD_RUN_ID: "123", GITHUB_REPOSITORY: "owner/repo", RELEASE_TAG: "v1.2.3", TAG_COMMIT: "c".repeat(40) };
	const repository = { full_name: env.GITHUB_REPOSITORY };
	const run = {
		id: 123, event: "push", path: ".github/workflows/build-binaries.yml", repository, head_repository: repository,
		head_branch: env.RELEASE_TAG, head_sha: env.TAG_COMMIT, status: "in_progress",
	};
	checkNativeSource(env, path => {
		assert.equal(path, "repos/owner/repo/actions/runs/123");
		return run;
	});
	for (const change of [
		{ id: 124 }, { event: "pull_request" }, { event: "workflow_dispatch" }, { path: ".github/workflows/ci.yml" },
		{ repository: { full_name: "other/repo" } }, { head_repository: null }, { head_branch: "main" }, { head_sha: "b".repeat(40) },
	]) assert.throws(() => checkNativeSource(env, () => ({ ...run, ...change })), /Expected Build Binaries/);
	for (const id of ["", "0", "../123"]) {
		assert.throws(() => checkNativeSource({ ...env, BUILD_RUN_ID: id }, () => assert.fail("invalid run ID reached API")), /Expected a build run ID/);
	}
});

test("the hosted build records all 14 staged addons and pack rejects changed, missing or extra bytes", t => {
	const root = mkdtempSync(join(tmpdir(), "release-native-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, "parts");
	mergeArtifacts(releaseTargets.map(target => {
		const { result, artifactDir } = stageArtifact(root, target);
		assert.equal(result.status, 0, result.stderr);
		return artifactDir;
	}), dir);
	const output = join(root, "output");
	const run = (command, extra) => execFileSync(process.execPath, [join(import.meta.dirname, "release-native.mjs"), command, dir],
		{ encoding: "utf8", env: { ...extra, PATH: process.env.PATH } });
	run("record", { GITHUB_OUTPUT: output });
	const [line] = readFileSync(output, "utf8").trimEnd().split("\n");
	assert.ok(line.startsWith("sha256="));
	const manifest = line.slice("sha256=".length);
	const expected = JSON.parse(manifest);
	assert.equal(Object.keys(expected).length, 14);
	const path = "native/prebuilds/linux-x64/senpi_pty.linux-x64.node";
	assert.equal(expected[path], createHash("sha256").update(ptyBytes("linux-x64")).digest("hex"));
	assert.equal(run("verify", { NATIVE_SHA256: manifest }).trim().split("\n").length, 14);
	assert.throws(() => nativeDigests(dir, "{}"), /every native file/);
	assert.throws(() => nativeDigests(dir, JSON.stringify({ ...expected, other: "a".repeat(64) })), /every native file/);
	const extra = join(dir, "other.node");
	writeFileSync(extra, "extra");
	assert.throws(() => nativeDigests(dir, manifest), /Unexpected native file/);
	rmSync(extra);
	for (const file of Object.keys(expected)) {
		const part = join(dir, file);
		const original = readFileSync(part);
		writeFileSync(part, "different");
		assert.throws(() => nativeDigests(dir, manifest), /SHA-256 mismatch/);
		rmSync(part);
		assert.throws(() => nativeDigests(dir, manifest), /Missing native file/);
		assert.throws(() => nativeDigests(dir, ""), /Missing native file/);
		writeFileSync(part, original);
	}
});

test("tag dispatch pins the native and standalone commits and pack checks that run before staging", () => {
	const github = { event_name: "push", sha: "c".repeat(40), run_id: "123", event: {} };
	for (const jobs of [binaries, publish]) {
		const native = jobs["native-prebuilds"];
		assert.equal(evaluate(native.with.fresh, { github, inputs: {} }), true);
		assert.equal(evaluate(native.with.fresh, { github, inputs: { dry_run: true } }), false);
		assert.equal(evaluate(native.with.ref, { github, inputs: {} }), github.sha);
	}
	const build = binaries.build;
	assert.equal(evaluate(build.steps[0].with.ref, { github }), github.sha);
	assert.equal(build.outputs.native_sha256, "${{ steps.native.outputs.sha256 }}");
	assert.match(build.steps.find(step => step.id === "native").run, /release-native\.mjs record/);
	const dispatch = binaries["publish-npm"].steps.find(step => step.id === "dispatch");
	assert.equal(dispatch.env.NATIVE_SHA256, "${{ needs.build.outputs.native_sha256 }}");
	assert.equal(evaluate(dispatch.env.TAG_PUSH, { github }), true);
	const steps = publish.pack.steps;
	const source = steps.find(step => step.run?.includes("release-native.mjs source"));
	const download = steps.find(step => step.name === "Download native prebuilds");
	const verify = steps.find(step => step.run?.includes("release-native.mjs verify"));
	const stage = steps.find(step => step.name === "Stage PTY prebuilds into the pty package");
	assert.ok(steps.indexOf(source) < steps.indexOf(download) && steps.indexOf(download) < steps.indexOf(verify) && steps.indexOf(verify) < steps.indexOf(stage));
	assert.equal(source.env.BUILD_RUN_ID, "${{ inputs.build_run_id }}");
	assert.equal(source.env.TAG_COMMIT, "${{ steps.tagged.outputs.commit }}");
	assert.equal(verify.env.NATIVE_SHA256, "${{ inputs.native_sha256 }}");
	for (const native_sha256 of ["", "manifest"]) {
		const context = {
			inputs: { native_sha256, build_run_id: "123", "publish-only": true, version: "1.2.3", hotfix_prs: "", shell_run_id: "" },
			github: { run_id: "456", token: "read" },
		};
		assert.equal(evaluate(publish["native-prebuilds"].if, context), !native_sha256);
		assert.equal(evaluateExpression(source.if, context), Boolean(native_sha256));
		assert.equal(evaluateExpression(verify.if, context), true);
		assert.equal(evaluate(download.with["run-id"], context), native_sha256 ? "123" : "456");
		assert.equal(evaluate(download.with["github-token"], context), native_sha256 ? "read" : "");
	}
});
