#!/usr/bin/env node

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { npmServes } from "./release-finalize.mjs";
import { evaluateExpression } from "./workflow-text.test-support.mjs";

const { jobs } = parse(
	readFileSync(
		new URL("../.github/workflows/build-binaries.yml", import.meta.url),
		"utf8",
	),
);

const publishWorkflow = parse(readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8"));
const FINALIZE = "node scripts/release-finalize.mjs";
const finalizeStep = (job) => {
	const step = job.steps.find((s) => s.run === FINALIZE);
	assert.ok(step, `no step runs ${FINALIZE}`);
	return step;
};
const bare = (expression) => expression.replace(/^\$\{\{\s*|\s*\}\}$/g, "");

describe("build-binaries.yml release recovery wiring (senpi#4173, senpi#6851)", () => {
	it("publish-npm only dispatches and finds the run: no step waits for it", () => {
		const job = jobs["publish-npm"];
		assert.ok(job["timeout-minutes"] <= 15, `publish-npm timeout ${job["timeout-minutes"]}`);
		assert.ok(job.steps.every((s) => !/gh run watch|await-dispatched-run|run view/.test(s.run ?? "")), "publish-npm still polls the publish run");
		const dispatch = job.steps.find((s) => s.id === "dispatch");
		assert.match(dispatch.run, /gh workflow run publish-npm\.yml --ref "\$\{RELEASE_TAG\}" -f version="\$\{VERSION\}" -f publish-only=true -f build_run_id="\$\{BUILD_RUN_ID\}"/);
		assert.equal(dispatch.env.BUILD_RUN_ID, "${{ github.run_id }}");
		assert.equal(publishWorkflow.on.workflow_dispatch.inputs.build_run_id.default, "");
	});

	// Run 52099747919: a hung download ate the job's whole time, so npm had the version and GitHub no release.
	for (const name of ["stage-github-release", "smoke-test-binaries"]) {
		it(`${name} tries a download that fails or hangs a second time, within the job's own limit`, () => {
			const job = jobs[name];
			const [first, second, ...rest] = job.steps.filter((s) => s.uses?.startsWith("actions/download-artifact@"));
			assert.equal(rest.length, 0);
			assert.equal(first["continue-on-error"], true);
			assert.equal(second["continue-on-error"], undefined);
			assert.deepEqual(second.with, first.with);
			for (const [outcome, runs] of [["success", false], ["failure", true], ["cancelled", true]])
				assert.equal(evaluateExpression(bare(second.if), { steps: { [first.id]: { outcome } } }), runs, outcome);
			assert.ok(first["timeout-minutes"] + second["timeout-minutes"] < job["timeout-minutes"]);
		});
	}

	it("publish-npm exposes the dispatched run id from its find step", () => {
		const job = jobs["publish-npm"];
		const match = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.run_id\s*\}\}$/.exec(job.outputs?.run_id ?? "");
		assert.ok(match, `publish-npm outputs.run_id: ${job.outputs?.run_id}`);
		const find = job.steps.find((s) => s.id === match[1]);
		assert.match(find.run, /run_id=.*>>\s*"\$\{GITHUB_OUTPUT\}"/);
	});

	it("finalize-release runs after smoke and staging whenever a publish run was dispatched, even after a failure", () => {
		const job = jobs["finalize-release"];
		assert.deepEqual([...job.needs].sort(), ["build", "publish-npm", "smoke-test-binaries", "stage-github-release"]);
		assert.equal(bare(job.if), "always() && inputs.dry_run != true && needs.publish-npm.result != 'skipped'");
		const step = finalizeStep(job);
		assert.equal(step.env.BUILD_RUN_ID, "${{ github.run_id }}");
		assert.equal(step.env.PUBLISH_RUN_ID, "${{ needs.publish-npm.outputs.run_id }}");
		assert.equal(step.env.DISPATCH_RESULT, "${{ needs.publish-npm.result }}");
		assert.deepEqual(job.permissions, { actions: "read", contents: "write", issues: "write" });
	});

	it("the publish run's finalize-github-release runs after its release job, only for a Build Binaries publish-only run", () => {
		const job = publishWorkflow.jobs["finalize-github-release"];
		assert.deepEqual([...job.needs].sort(), ["release", "wait-npm-propagation"].sort());
		// senpi#10065: only the upload result and this job's own comparison gate finalization.
		assert.match(bare(job.if), /^(?:inputs\.ask-publishing-right != true && )?!cancelled\(\) && /);
		for (const waiter of ["success", "failure", "skipped", "cancelled"]) {
			for (const upload of ["success", "failure", "skipped", "cancelled"]) {
				const needs = { release: { result: upload }, "wait-npm-propagation": { result: waiter } };
				const inputs = { "publish-only": true, dry_run: false, build_run_id: "42" };
				const starts = (changes, cancelled = false) => evaluateExpression(bare(job.if), { needs, inputs: { ...inputs, ...changes }, cancelled });
				assert.equal(starts({}), upload === "success");
				assert.equal(starts({}, true), false);
				for (const changes of [{ dry_run: true }, { "publish-only": false }, { build_run_id: "" }]) assert.equal(starts(changes), false);
			}
		}
		const readback = publishWorkflow.jobs["verify-npm-readback"];
		const wait = publishWorkflow.jobs["wait-npm-propagation"];
		assert.deepEqual(wait.needs, ["release", "pool"]);
		assert.ok(wait["timeout-minutes"] > 45);
		assert.deepEqual(wait.permissions, { contents: "read" });
		assert.deepEqual(readback.needs, ["release", "wait-npm-propagation"]);
		assert.equal(readback["runs-on"], "ubuntu-latest");
		assert.equal(readback["timeout-minutes"], 10);
		assert.equal(readback.permissions.contents, "read");
		assert.ok(!JSON.stringify(readback).includes("id-token"));
		const step = finalizeStep(job);
		const compare = job.steps.find((s) => s.id === "compare");
		assert.deepEqual(compare, readback.steps.at(-1));
		const passed = { status: "completed", conclusion: "success" };
		assert.ok(npmServes([{ name: job.name ?? "finalize-github-release", ...passed, steps: [{ name: compare.name, ...passed }] }]));
		assert.ok(job.steps.indexOf(compare) < job.steps.indexOf(step));
		assert.equal(compare["continue-on-error"], undefined);
		assert.equal(compare["timeout-minutes"], 5);
		assert.equal(step.env.READBACK_RESULT, "${{ steps.compare.outcome }}");
		for (const outcome of ["success", "skipped", "failure", "cancelled"]) {
			assert.equal(evaluateExpression(bare(step.if), { steps: { compare: { outcome } } }), outcome === "success");
		}
		assert.equal(step.env.BUILD_RUN_ID, "${{ inputs.build_run_id }}");
		assert.equal(step.env.PUBLISH_RUN_ID, "${{ github.run_id }}");
		assert.equal(step.env.RELEASE_TAG, "v${{ inputs.version }}");
		assert.equal(step.env.DISPATCH_RESULT, undefined);
		// Only the hosted publisher gets id-token: write. No publish token reaches this job.
		assert.deepEqual(job.permissions, { actions: "read", contents: "write", issues: "write" });
		assert.ok(!JSON.stringify(job).includes("UPSTREAM_AUTOMATION_TOKEN"));
	});

	it("both finalize jobs share one concurrency group per tag and never cancel each other", () => {
		const group = (job, context) => job.concurrency.group.replace(/\$\{\{ (.*?) \}\}/g, (_, expression) => evaluateExpression(expression, context));
		const tag = "v2026.11.16-1";
		const binaries = group(jobs["finalize-release"], { github: { event: { inputs: {} }, ref_name: tag } });
		const dispatched = group(jobs["finalize-release"], { github: { event: { inputs: { tag } }, ref_name: "main" } });
		const publish = group(publishWorkflow.jobs["finalize-github-release"], { inputs: { version: "2026.11.16-1" } });
		assert.equal(binaries, `release-finalize-${tag}`);
		assert.equal(dispatched, binaries);
		assert.equal(publish, binaries);
		for (const job of [jobs["finalize-release"], publishWorkflow.jobs["finalize-github-release"]]) assert.equal(job.concurrency["cancel-in-progress"], false);
	});

	it("only the finalize job publishes, reports or cleans up the GitHub Release", () => {
		for (const [name, job] of Object.entries(jobs)) {
			if (name === "finalize-release" || name === "stage-github-release") continue;
			assert.ok(!JSON.stringify(job).match(/gh release (edit|delete)|release-draft-cleanup|release-smoke-failure-issue/), name);
		}
	});
});
