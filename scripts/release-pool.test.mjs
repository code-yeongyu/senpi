import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { selectPool } from "./release-pool.mjs";
import { evaluateExpression, REPOSITORY, RUNNER_CONTEXTS, runnerFor } from "./workflow-text.test-support.mjs";

const workflow = (file) => parse(readFileSync(new URL(`../.github/workflows/${file}.yml`, import.meta.url), "utf8"));
const success = { status: "completed", conclusion: "success" };

// senpi#10065: the queued job itself cannot enforce a start deadline.
function probe(overrides) {
	let elapsed = 0;
	const calls = [];
	const select = () => selectPool({
		eligible: true,
		now: () => elapsed,
		sleep: (ms) => { elapsed += ms; },
		dispatch: () => { calls.push("dispatch"); return 42; },
		status: () => ({ status: "queued" }),
		cancel: (id) => calls.push(`cancel ${id}`),
		...overrides,
	});
	return { calls, select, elapsed: () => elapsed };
}

test("a quick probe chooses InstaBox once, without a fixed wait", async () => {
	const run = probe({ status: () => success });
	assert.equal((await run.select()).pool, "instabox");
	assert.deepEqual(run.calls, ["dispatch"]);
	assert.equal(run.elapsed(), 0);
});

test("a missing runner falls back at three minutes even if the probe later starts", async () => {
	const run = probe({ status: () => run.elapsed() >= 180_000 ? success : { status: "in_progress" } });
	assert.equal((await run.select()).pool, "hosted");
	assert.equal(run.elapsed(), 180_000);
	assert.deepEqual(run.calls, ["dispatch", "cancel 42"]);
});

test("a failed, unidentified or unreachable probe cannot block or repeat the release", async () => {
	const fail = () => { throw new Error("offline"); };
	for (const overrides of [
		{ dispatch: fail }, { dispatch: () => undefined }, { status: fail }, { status: fail, cancel: fail },
		{ status: () => ({ status: "completed", conclusion: "failure" }) },
	]) {
		const run = probe(overrides);
		assert.equal((await run.select()).pool, "hosted");
		assert.ok(run.calls.filter((call) => call === "dispatch").length <= 1);
	}
	const outside = probe({ eligible: false });
	assert.equal((await outside.select()).pool, "hosted");
	assert.deepEqual(outside.calls, []);
});

test("only the owning release events can dispatch a probe, and the probe can never start another job", () => {
	const selector = workflow("release-pool").jobs.select;
	const eligible = selector.steps.find(({ id }) => id === "select").env.ELIGIBLE;
	const { jobs } = workflow("build-binaries");
	assert.deepEqual(jobs.probe.permissions, {});
	assert.deepEqual(jobs.probe.steps, [{ run: 'echo "InstaBox release probe started" >> "$GITHUB_STEP_SUMMARY"' }]);
	const inputs = { dry_run: true, probe_only: true };
	for (const workflow of ["Release", "Build Binaries", "Native Prebuilds"]) {
		for (const repository of [REPOSITORY, "fork/senpi"]) {
			for (const event of [...Object.values(RUNNER_CONTEXTS), { event_name: "push", ref_type: "tag" }, { event_name: "issues" }]) {
				const github = { ...event, workflow, repository };
				const expected = repository === REPOSITORY && (workflow === "Build Binaries" && event.ref_type === "tag" ||
					workflow !== "Native Prebuilds" && event.event_name === "workflow_dispatch");
				assert.equal(Boolean(evaluateExpression(eligible.slice(3, -2), { github })), expected);
				const paid = repository === REPOSITORY && github.event_name === "workflow_dispatch";
				assert.equal(runnerFor(jobs.probe, { github, inputs }), paid ? "instabox-large" : "ubuntu-latest");
			}
		}
	}
	assert.equal(evaluateExpression(jobs.pool.if.slice(3, -2), { inputs }), false);
	assert.equal(jobs["native-prebuilds"].needs, "pool");
	assert.equal(evaluateExpression(jobs.build.if.slice(3, -2), { inputs, needs: {} }), false);
	for (const name of ["stage-github-release", "publish-npm", "finalize-release"]) {
		assert.equal(evaluateExpression(jobs[name].if.slice(3, -2), { inputs, needs: {} }), false);
	}
});
