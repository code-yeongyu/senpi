#!/usr/bin/env node

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { evaluateExpression, isTruthy, jobStep, workflowJob } from "./workflow-text.test-support.mjs";

const text = readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8");
const workflow = parse(text);

const statusFunction = /\b(?:always|cancelled|failure|success)\(\)/;
const list = value => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

function ancestorsOf(jobs, name, seen = new Set()) {
	if (seen.has(name)) return seen;
	seen.add(name);
	for (const need of list(jobs[name]?.needs)) ancestorsOf(jobs, need, seen);
	return seen;
}

/**
 * Models the job-level default success() rule. With no status function in `if`, GitHub applies success()
 * to every transitive ancestor, rather than only the direct `needs` entries.
 * `runCancelled` is a person cancelling the whole run. One job with the result "cancelled" leaves it false.
 */
function runStatuses({ inputs, github = { ref: "refs/heads/main" }, workflowData = workflow, forcedResults = {}, runCancelled = false }) {
	const jobs = workflowData.jobs;
	const statuses = new Map();
	const outputs = new Map();
	const running = new Set();
	const resolve = name => {
		if (statuses.has(name)) return statuses.get(name);
		assert.ok(!running.has(name), `cycle at ${name}`);
		running.add(name);
		const job = jobs[name];
		assert.ok(job, `unknown dependency ${name}`);
		for (const need of list(job.needs)) resolve(need);
		if (forcedResults[name]) {
			const result = forcedResults[name];
			statuses.set(name, result);
			outputs.set(name, result === "success" ? { ready: "true" } : {});
			running.delete(name);
			return result;
		}
		const needs = Object.fromEntries(list(job.needs).map(need => [need, { result: statuses.get(need), outputs: outputs.get(need) ?? {} }]));
		const source = typeof job.if === "string" ? job.if.slice(3, -2) : "true";
		const context = { inputs, github, needs, cancelled: runCancelled, failure: false };
		const implicitSuccess = statusFunction.test(source) || [...ancestorsOf(jobs, name)].every(ancestor => ancestor === name || statuses.get(ancestor) === "success");
		const starts = implicitSuccess && isTruthy(evaluateExpression(source, context));
		const result = starts ? "success" : "skipped";
		statuses.set(name, result);
		outputs.set(name, result === "success" ? { ready: "true" } : {});
		running.delete(name);
		return result;
	};
	for (const name of Object.keys(jobs)) resolve(name);
	return Object.fromEntries([...statuses].map(([name, result]) => [name, result]));
}

const defaults = Object.fromEntries(Object.entries(workflow.on.workflow_dispatch.inputs).map(([name, input]) => [name, input.default]));
function workflowBeforePublishingRightProbe() {
	const oldWorkflow = structuredClone(workflow);
	delete oldWorkflow.jobs["ask-publishing-right"];
	for (const job of Object.values(oldWorkflow.jobs)) {
		if (typeof job.if === "string") job.if = job.if.replace(/^\$\{\{ inputs\.ask-publishing-right != true && /, "${{ ");
	}
	return oldWorkflow;
}

const workflowBeforeProbe = workflowBeforePublishingRightProbe();
const cases = [
	{
		name: "live publish-only from a tag with handed-over native parts",
		inputs: { ...defaults, "publish-only": true, version: "2026.12.30-3", build_run_id: "52706945232", native_sha256: "{}" },
		github: { ref: "refs/tags/v2026.12.30-3" },
		expected: ["pack", "pool", "release", "wait-npm-propagation", "finalize-github-release"],
	},
	{
		name: "publish-only by hand without handed-over native parts",
		inputs: { ...defaults, "publish-only": true, version: "2026.12.30-3" },
		github: { ref: "refs/tags/v2026.12.30-3" },
		expected: ["native-prebuilds", "pack", "pool", "release", "wait-npm-propagation", "verify-npm-readback"],
	},
	{
		name: "preparation",
		inputs: { ...defaults },
		github: { ref: "refs/heads/main" },
		expected: ["pool", "preflight", "stamp", "push-credential", "push-release"],
	},
	{
		name: "dry run",
		inputs: { ...defaults, dry_run: true },
		github: { ref: "refs/heads/main" },
		expected: ["pool", "preflight", "stamp"],
	},
	{
		name: "shell release",
		inputs: { ...defaults, shell_run_id: "7" },
		github: { ref: "refs/heads/main" },
		expected: ["pool", "shell-pack", "shell-release", "shell-wait", "shell-verify"],
	},
];

describe("publish workflow job status model", () => {
	for (const scenario of cases) {
		it(scenario.name, () => {
			const statuses = runStatuses(scenario);
			const started = Object.entries(statuses).filter(([, result]) => result === "success").map(([name]) => name).sort();
			assert.deepEqual(started, [...scenario.expected].sort());
			assert.equal(Object.keys(statuses).length, Object.keys(workflow.jobs).length);
		});
	}

	it("runs readback after a waiter failure, cancellation or skip", () => {
		for (const waiter of ["failure", "cancelled", "skipped"]) {
			const publish = runStatuses({ ...cases[0], forcedResults: { "wait-npm-propagation": waiter } });
			assert.equal(publish["finalize-github-release"], "success", waiter);
			const manual = runStatuses({ ...cases[1], forcedResults: { "wait-npm-propagation": waiter } });
			assert.equal(manual["verify-npm-readback"], "success", waiter);
			const shell = runStatuses({ ...cases[4], forcedResults: { "shell-wait": waiter } });
			assert.equal(shell["shell-verify"], "success", waiter);
		}
		const poolFailed = runStatuses({ ...cases[0], forcedResults: { pool: "failure" } });
		assert.equal(poolFailed.pool, "failure");
		assert.equal(poolFailed["wait-npm-propagation"], "success");
	});

	it("starts no readback and opens no release after the whole run was cancelled", () => {
		const uploaded = { pool: "success", pack: "success", release: "success", "wait-npm-propagation": "cancelled" };
		for (const [scenario, forcedResults, job] of [
			[cases[0], uploaded, "finalize-github-release"],
			[cases[1], uploaded, "verify-npm-readback"],
			[cases[4], { "shell-release": "success", "shell-wait": "cancelled" }, "shell-verify"],
		]) {
			assert.equal(runStatuses({ ...scenario, forcedResults })[job], "success", job + " without a cancelled run");
			assert.equal(runStatuses({ ...scenario, forcedResults, runCancelled: true })[job], "skipped", job);
		}
	});

	it("refuses a skipped waiter only on the first attempt", () => {
		const stepCases = [
			["verify-npm-readback", "Refuse a skipped npm waiter", "wait-npm-propagation", { "publish-only": true, build_run_id: "" }, "release"],
			["shell-verify", "Refuse a skipped shell waiter", "shell-wait", { shell_run_id: "7" }, "shell-release"],
			["finalize-github-release", "Refuse a skipped npm waiter", "wait-npm-propagation", { "publish-only": true, build_run_id: "42" }, "release"],
		];
		for (const [jobName, stepName, waiterName, extraInputs, uploadName] of stepCases) {
			const step = jobStep(workflowJob(text, jobName), stepName);
			const source = step.match(/\n        if: \$\{\{ (.*) \}\}\n/)?.[1];
			assert.ok(source, `${jobName} must have a step condition`);
			for (const waiter of ["success", "failure", "cancelled"]) {
				for (const attempt of ["1", "2", "3"]) {
					assert.equal(evaluateExpression(source, { needs: { [waiterName]: { result: waiter }, [uploadName]: { result: "success" } }, github: { run_attempt: attempt }, inputs: extraInputs, cancelled: false }), false, `${jobName} ${waiter} attempt ${attempt}`);
				}
			}
			assert.equal(evaluateExpression(source, { needs: { [waiterName]: { result: "skipped" }, [uploadName]: { result: "success" } }, github: { run_attempt: "1" }, inputs: extraInputs, cancelled: false }), true, `${jobName} skipped attempt 1`);
			for (const attempt of ["2", "3"]) {
				assert.equal(evaluateExpression(source, { needs: { [waiterName]: { result: "skipped" }, [uploadName]: { result: "success" } }, github: { run_attempt: attempt }, inputs: extraInputs, cancelled: false }), false, `${jobName} skipped attempt ${attempt}`);
			}
		}
	});

	it("reproduces the old skip in memory and keeps the regression fixed", () => {
		const scenario = cases[0];
		const oldWorkflow = structuredClone(workflow);
		oldWorkflow.jobs["wait-npm-propagation"].if = "${{ inputs.publish-only == true && inputs.dry_run != true && needs.release.result == 'success' }}";
		const before = runStatuses({ ...scenario, workflowData: oldWorkflow });
		assert.equal(before["wait-npm-propagation"], "skipped");
		assert.equal(runStatuses(scenario)["wait-npm-propagation"], "success");
	});

	it("isolates the publishing-right probe without changing the five release run shapes", () => {
		const started = (statuses) => Object.entries(statuses).filter(([, result]) => result === "success").map(([name]) => name).sort();
		for (const scenario of cases) {
			const oldStarted = started(runStatuses({ ...scenario, workflowData: workflowBeforeProbe }));
			const currentStarted = started(runStatuses({ ...scenario, inputs: { ...scenario.inputs, "ask-publishing-right": false } }));
			assert.deepEqual(currentStarted, oldStarted, scenario.name);
			assert.deepEqual(
				started(runStatuses({ ...scenario, github: { ...scenario.github, event_name: "workflow_dispatch" }, inputs: { ...scenario.inputs, "ask-publishing-right": true } })),
				["ask-publishing-right"],
				scenario.name,
			);
		}
	});
});
