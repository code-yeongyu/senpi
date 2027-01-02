import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { selectPool } from "./release-pool.mjs";
import { evaluateExpression, REPOSITORY, RUNNER_CONTEXTS, runnerFor } from "./workflow-text.test-support.mjs";

const workflow = (file) => parse(readFileSync(new URL(`../.github/workflows/${file}.yml`, import.meta.url), "utf8"));
const success = { status: "completed", conclusion: "success" };

test("the workflow redirection keeps the summary markdown on stdout and the decision in stderr", () => {
	const root = mkdtempSync(join(tmpdir(), "release-pool-output-"));
	try {
		const summary = join(root, "summary");
		const output = join(root, "output");
		const result = spawnSync("bash", ["-e", "-c", "node scripts/release-pool.mjs >> \"\$GITHUB_STEP_SUMMARY\""], {
			cwd: process.cwd(),
			encoding: "utf8",
			env: {
				...process.env,
				GITHUB_STEP_SUMMARY: summary,
				GITHUB_OUTPUT: output,
				REQUESTED_POOL: "hosted",
				ELIGIBLE: "true",
			},
		});
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout, "");
		assert.equal(readFileSync(summary, "utf8"), "## Linux release runners\n\n**hosted** — hosted requested.\n");
		assert.match(result.stderr, /Linux release runner decision: hosted; reason: hosted requested\./);
		assert.equal(readFileSync(output, "utf8"), "pool=hosted\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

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

test("a transient 404 is retried and a later successful probe chooses InstaBox", async () => {
	let reads = 0;
	const run = probe({
		status: () => {
			reads += 1;
			if (reads === 1) throw Object.assign(new Error("not ready"), { statusCode: 404 });
			return success;
		},
	});
	const result = await run.select();
	assert.equal(result.pool, "instabox");
	assert.equal(reads, 2);
	assert.match(result.reason, /404/);
	assert.doesNotMatch(result.reason, /not ready/);
	assert.deepEqual(run.calls, ["dispatch"]);
});

test("status errors poll until the deadline, then cancel exactly once", async () => {
	const run = probe({
		status: () => { throw Object.assign(new Error("not ready"), { statusCode: 503 }); },
	});
	const result = await run.select();
	assert.equal(result.pool, "hosted");
	assert.equal(run.elapsed(), 180_000);
	assert.deepEqual(run.calls, ["dispatch", "cancel 42"]);
	assert.match(result.reason, /503/);
	assert.doesNotMatch(result.reason, /not ready/);
});

test("a successful probe observed after the deadline stays hosted", async () => {
	let elapsed = 0;
	let reads = 0;
	const calls = [];
	const result = await selectPool({
		eligible: true,
		now: () => elapsed,
		sleep: (ms) => { elapsed += ms; },
		dispatch: () => 42,
		status: () => {
			reads += 1;
			elapsed += 180_001;
			return success;
		},
		cancel: (id) => calls.push(`cancel ${id}`),
	});
	assert.equal(result.pool, "hosted");
	assert.equal(reads, 1);
	assert.deepEqual(calls, ["cancel 42"]);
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
				const expected = repository === REPOSITORY && workflow === "Release" && event.event_name === "workflow_dispatch";
				assert.equal(Boolean(evaluateExpression(eligible.slice(3, -2), { github })), expected);
				const paid = repository === REPOSITORY && github.event_name === "workflow_dispatch";
				assert.equal(runnerFor(jobs.probe, { github, inputs }), paid ? "instabox-large" : "ubuntu-latest");
			}
		}
	}
	assert.equal(jobs.pool, undefined);
	assert.equal(jobs["native-prebuilds"].needs, "native-early");
	assert.equal(jobs["native-early"].needs, undefined);
	assert.equal(jobs["native-early"].permissions.checks, undefined);
	assert.equal(evaluateExpression(jobs["native-prebuilds"].if.slice(3, -2), { inputs }), false);
	assert.equal(evaluateExpression(jobs["native-prebuilds"].if.slice(3, -2), { inputs: {} }), true);
	assert.equal(evaluateExpression(jobs.build.if.slice(3, -2), { inputs, needs: {} }), false);
	for (const name of ["stage-github-release", "publish-npm", "finalize-release"]) {
		assert.equal(evaluateExpression(jobs[name].if.slice(3, -2), { inputs, needs: {} }), false);
	}
});

// senpi#10069: the operator's choice applies to the entire dispatch, including the publish-only handoff.
test("only auto can start a probe, and a tag push defaults to auto", async () => {
	const selector = workflow("release-pool");
	const env = selector.jobs.select.steps.find(({ id }) => id === "select").env;
	for (const file of ["publish-npm", "build-binaries"]) {
		const { on, jobs } = workflow(file);
		const choice = on.workflow_dispatch.inputs.pool;
		assert.equal(choice.type, "choice");
		assert.equal(choice.default, "auto");
		assert.deepEqual(choice.options, ["auto", "hosted"]);
		for (const inputs of [{}, { pool: "auto" }, { pool: "hosted" }]) {
			const choice = jobs.pool?.with.pool ?? jobs["publish-npm"].steps.find(step => step.id === "dispatch").env.RELEASE_POOL;
			const pool = evaluateExpression(choice.slice(3, -2), { inputs });
			const requestedPool = evaluateExpression(env.REQUESTED_POOL.slice(3, -2), { inputs: { pool } });
			const run = probe({ requestedPool, status: () => success });
			const hosted = inputs.pool === "hosted";
			assert.equal((await run.select()).pool, hosted ? "hosted" : "instabox");
			assert.deepEqual(run.calls, hosted ? [] : ["dispatch"]);
			assert.equal(run.elapsed(), 0);
		}
	}
	const github = { ...RUNNER_CONTEXTS.workflow_dispatch, workflow: "Build Binaries" };
	const inputs = { probe_only: true, dry_run: true, pool: "hosted" };
	const job = workflow("build-binaries").jobs.probe;
	assert.equal(evaluateExpression(job.if.slice(3, -2), { github, inputs }), false);
	assert.equal(runnerFor(job, { github, inputs }), "ubuntu-latest");
});

test("Build Binaries forwards the requested pool to the tagged publish-only run", () => {
	const dispatch = workflow("build-binaries").jobs["publish-npm"].steps.find(({ id }) => id === "dispatch");
	for (const inputs of [{}, { pool: "auto" }, { pool: "hosted" }]) {
		const pool = evaluateExpression(dispatch.env.RELEASE_POOL.slice(3, -2), { inputs });
		const digests = JSON.stringify({ "part.node": "d".repeat(64) });
		const args = execFileSync("bash", ["-c", `gh() { printf '%s\\n' "$@"; }\n${dispatch.run}`], {
			encoding: "utf8",
			env: { PATH: process.env.PATH, GITHUB_OUTPUT: "/dev/null", RELEASE_TAG: "v1.2.3", BUILD_RUN_ID: "42", RELEASE_POOL: pool, TAG_PUSH: "true", NATIVE_SHA256: digests },
		}).trim().split("\n");
		assert.deepEqual(args.slice(0, 5), ["workflow", "run", "publish-npm.yml", "--ref", "v1.2.3"]);
		assert.ok(args.includes("publish-only=true"));
		assert.ok(args.includes("build_run_id=42"));
		assert.ok(args.includes(`native_sha256=${digests}`));
		assert.deepEqual(args.filter((arg) => arg.startsWith("pool=")), [`pool=${inputs.pool ?? "auto"}`]);
	}
});
