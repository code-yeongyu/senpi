#!/usr/bin/env node
// senpi#6851: Build Binaries no longer holds a runner while npm publishes. Each half of the release (the binary smoke +
// staging, and the publish-only npm run) runs scripts/release-finalize.mjs when it is done, and the script acts only
// once both are. Release contract: the GitHub Release is published only after staging, every smoke row and npm
// succeeded (staging runs beside the smoke since senpi#3457), a smoke failure after npm opens the rollback issue, a
// failed half runs the draft cleanup, and a second finalize repeats nothing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { cleanupFakes, fakeBin } from "./build-binaries-release-recovery.test-support.mjs";
import { finalizeDecision, npmServes, npmState, smokeState, stageState } from "./release-finalize.mjs";

afterEach(cleanupFakes);

const script = fileURLToPath(new URL("./release-finalize.mjs", import.meta.url));
const job = (name, status, conclusion = null) => ({ name, status, conclusion, run_attempt: 1 });

describe("release-finalize.mjs: reading both halves (senpi#6851)", () => {
	it("reads staging as pending until its job completed, and as skipped when the run ended without it", () => {
		assert.equal(stageState([], "in_progress"), "pending");
		assert.equal(stageState([job("stage-github-release", "queued")], "in_progress"), "pending");
		assert.equal(stageState([job("stage-github-release", "completed", "failure")], ""), "failure");
		assert.equal(stageState([job("build", "completed", "failure")], "completed"), "skipped");
	});

	it("reads the smoke matrix as pending until every row completed, and passed only when every row succeeded", () => {
		const rows = (...conclusions) => conclusions.map((conclusion, index) =>
			job(`smoke-test-binaries (${["ubuntu-latest", "macos-latest", "windows-latest"][index]})`, conclusion ? "completed" : "in_progress", conclusion));
		assert.equal(smokeState([job("build", "in_progress")], "in_progress"), "pending", "rows appear once build is done");
		assert.equal(smokeState(rows("success", null, "success"), "in_progress"), "pending");
		assert.equal(smokeState(rows("success", "failure", null), "in_progress"), "pending", "a failure waits for the other rows");
		assert.equal(smokeState(rows("success", "success", "success"), ""), "passed");
		assert.equal(smokeState(rows("success", "failure", "success"), ""), "failed");
		assert.equal(smokeState(rows("success", "timed_out", "success"), ""), "failed");
		assert.equal(smokeState(rows("success", "cancelled", "success"), ""), "unfinished");
		assert.equal(smokeState([job("build", "completed", "failure")], "completed"), "unfinished", "a finished run without rows smoked nothing");
	});

	it("reads npm from the publish run's release job, the only publisher", () => {
		const read = (jobs, runStatus, extra = {}) => npmState({ dispatchResult: "", publishRunId: "9", jobs, runStatus, ...extra });
		assert.equal(read([job("release", "completed", "success")], ""), "success");
		// The run is still in progress while its own finalize job runs; the release job's result decides.
		assert.equal(read([job("release", "completed", "failure")], "in_progress"), "failure");
		assert.equal(read([job("release", "completed", "skipped")], ""), "failure");
		assert.equal(read([job("native-prebuilds / Plan native prebuilds", "in_progress")], "in_progress"), "pending");
		assert.equal(read([], "completed"), "failure", "a finished run whose release job never ran did not publish");
		assert.equal(read([], "", { dispatchResult: "failure" }), "failure", "a failed dispatch publishes nothing");
		assert.equal(read([], "", { publishRunId: "" }), "failure");
	});

	it("reads from the readback job whether npm serves the file", () => {
		assert.equal(npmServes([job("verify-npm-readback", "completed", "success")], ""), true);
		assert.equal(npmServes([job("verify-npm-readback", "completed", "skipped")], ""), false);
		assert.equal(npmServes([job("verify-npm-readback", "completed", "failure")], ""), false);
		assert.equal(npmServes([job("verify-npm-readback", "in_progress")], "in_progress"), false);
		assert.equal(npmServes([], "in_progress"), false, "the job is listed only after release is done");
		assert.equal(npmServes([], "completed"), false, "a finished run without the job checked nothing");
	});

	it("acts only when staging, every smoke row and npm are done, and publishes only when all three succeeded", () => {
		const table = [
			// npm,      stage,       smoke,        action,     exit
			["pending", "success", "passed", "wait", 0],
			["success", "pending", "passed", "wait", 0],
			["success", "success", "pending", "wait", 0],
			["pending", "pending", "pending", "wait", 0],
			["success", "success", "passed", "publish", 0],
			["success", "success", "failed", "report", 1],
			["success", "skipped", "failed", "report", 1],
			["success", "success", "unfinished", "cleanup", 1],
			["success", "failure", "passed", "cleanup", 1],
			["success", "cancelled", "passed", "cleanup", 1],
			["success", "skipped", "unfinished", "none", 1],
			["failure", "success", "passed", "cleanup", 1],
			["failure", "success", "failed", "cleanup", 1],
			["failure", "failure", "passed", "cleanup", 1],
			["failure", "skipped", "unfinished", "none", 1],
		];
		for (const [npm, stage, smoke, action, exit] of table) {
			assert.deepEqual(finalizeDecision({ npm, served: true, stage, smoke }), { action, exit }, `${npm} / ${stage} / smoke ${smoke}`);
		}
	});
});

describe("release-finalize.mjs: the script (senpi#6851)", () => {
	const BUILD_OK = [
		job("build", "completed", "success"),
		job("smoke-test-binaries (ubuntu-latest)", "completed", "success"),
		job("smoke-test-binaries (macos-latest)", "completed", "success"),
		job("smoke-test-binaries (windows-latest)", "completed", "success"),
		job("stage-github-release", "completed", "success"),
	];

	/** Runs the script on fake gh/npm; build run 11, publish run 22, tag v2026.11.16-1. */
	function finalize({ buildJobs = BUILD_OK, buildStatus = "in_progress", publishJobs = [], publishStatus = "in_progress", isDraft = "true", existingTitle = "", npmHas = false, env = {} }) {
		const gh = fakeBin(
			"gh",
			`echo "$*" >> "$LOG"
case "$*" in
  "api --paginate --slurp repos/o/r/actions/runs/11/jobs") cat "$DIR/build.json" ;;
  "api --paginate --slurp repos/o/r/actions/runs/22/jobs") cat "$DIR/publish.json" ;;
  "api repos/o/r/actions/runs/11 --jq .status") echo "$BUILD_STATUS" ;;
  "api repos/o/r/actions/runs/22 --jq .status") echo "$PUBLISH_STATUS" ;;
  "api --paginate --slurp repos/o/r/actions/runs/11/attempts/2/jobs") cat "$DIR/build.json" ;;
  "release view"*) echo "$IS_DRAFT" ;;
  "release edit"*|"release delete"*) exit 0 ;;
  "issue list"*) echo "$EXISTING_TITLE" ;;
  "issue create"*) previous=""; for arg; do [ "$previous" = --body-file ] && cp "$arg" "$DIR/issue-body.md"; previous="$arg"; done; echo https://github.com/o/r/issues/7 ;;
  "run view"*) echo "$PUBLISH_STATUS " ;;
  "run list"*displayTitle*) echo "" ;;
  "run list"*) echo 0 ;;
  *) echo "unexpected gh $*" >&2; exit 2 ;;
esac`,
		);
		const npm = fakeBin(
			"npm",
			`echo "$*" >> "$LOG"
case "$*" in
  *" time --json") echo '{"2026.11.15-2":"2026-11-15T00:00:00Z","2026.11.16-1":"2026-11-16T00:00:00Z"}' ;;
  *) if [ "$NPM_HAS" = true ]; then echo 2026.11.16-1; else echo "npm error code E404" >&2; exit 1; fi ;;
esac`,
		);
		writeFileSync(join(gh.root, "build.json"), JSON.stringify([{ jobs: buildJobs }]));
		writeFileSync(join(gh.root, "publish.json"), JSON.stringify([{ jobs: publishJobs }]));
		const result = spawnSync(process.execPath, [script], {
			encoding: "utf8",
			env: {
				PATH: `${gh.root}:${npm.root}:${process.env.PATH}`,
				DIR: gh.root,
				BUILD_STATUS: buildStatus,
				PUBLISH_STATUS: publishStatus,
				IS_DRAFT: isDraft,
				EXISTING_TITLE: existingTitle,
				NPM_HAS: String(npmHas),
				RELEASE_TAG: "v2026.11.16-1",
				GH_REPO: "o/r",
				BUILD_RUN_ID: "11",
				PUBLISH_RUN_ID: "22",
				...env,
			},
		});
		const calls = gh.calls();
		return { result, output: result.stdout + result.stderr, calls, issueBody: () => readFileSync(join(gh.root, "issue-body.md"), "utf8"), did: (prefix) => calls.filter((call) => call.startsWith(prefix)) };
	}

	it("Build Binaries side, npm still publishing: does nothing and stays green, leaving it to the publish run", () => {
		const run = finalize({ publishJobs: [job("release", "in_progress")], env: { DISPATCH_RESULT: "success" } });
		assert.equal(run.result.status, 0, run.output);
		assert.match(run.output, /-> wait/);
		assert.deepEqual([...run.did("release"), ...run.did("issue")], []);
	});

	it("Build Binaries side, npm published but not serving the file yet: leaves the page to the publish run", () => {
		for (const readback of [[], [job("verify-npm-readback", "completed", "skipped")], [job("verify-npm-readback", "in_progress")], [job("verify-npm-readback", "completed", "failure")]]) {
			const run = finalize({ publishJobs: [job("release", "completed", "success"), ...readback], env: { DISPATCH_RESULT: "success" } });
			assert.equal(run.result.status, 0, run.output);
			assert.match(run.output, /file not served yet.*-> wait/);
			assert.deepEqual([...run.did("release"), ...run.did("issue")], []);
		}
	});

	// senpi#10065: both completion orders require the hosted comparison for this publish run.
	it("accepts the local comparison in the publish job and waits for that job on the binary side", () => {
		const release = job("release", "completed", "success");
		const manual = job("verify-npm-readback", "completed", "skipped");
		const check = (status, conclusion, env, comparison = "success") => finalize({
			publishJobs: [release, manual, {
				...job("finalize-github-release", status, conclusion),
				steps: [job("Compare npm packages with the uploaded tarballs", "completed", comparison)],
			}], env,
		});
		const local = { GITHUB_RUN_ID: "22", READBACK_RESULT: "success" };
		const remote = { ...local, GITHUB_RUN_ID: "11", DISPATCH_RESULT: "success" };
		for (const env of [remote, { ...local, GITHUB_RUN_ID: "11" }, { ...local, READBACK_RESULT: "failure" }]) {
			assert.deepEqual(check("in_progress", null, env).did("release edit"), []);
		}
		for (const result of ["failure", "skipped", "cancelled"]) {
			assert.deepEqual(check("completed", result, remote).did("release edit"), []);
			assert.deepEqual(check("completed", "success", remote, result).did("release edit"), []);
		}
		for (const run of [check("in_progress", null, local), check("completed", "success", remote)]) {
			assert.equal(run.result.status, 0, run.output);
			assert.deepEqual(run.did("release edit"), ["release edit v2026.11.16-1 --draft=false"]);
		}
	});

	it("publish side, staging not done yet: does nothing, leaving it to Build Binaries", () => {
		const run = finalize({ buildJobs: [job("build", "completed", "success"), job("smoke-test-binaries (macos-latest)", "queued")], publishJobs: [job("release", "completed", "success")] });
		assert.equal(run.result.status, 0, run.output);
		assert.deepEqual(run.did("release"), []);
	});

	it("publish side, staged but a smoke row still running: does nothing, leaving it to Build Binaries", () => {
		const buildJobs = [...BUILD_OK.slice(0, 2), job("smoke-test-binaries (macos-latest)", "queued"), ...BUILD_OK.slice(3)];
		const run = finalize({ buildJobs, publishJobs: [job("release", "completed", "success")] });
		assert.equal(run.result.status, 0, run.output);
		assert.match(run.output, /smoke pending -> wait/);
		assert.deepEqual(run.did("release"), []);
	});

	it("a smoke row cancelled after npm published: keeps the draft private and says to re-run the smoke", () => {
		const buildJobs = [...BUILD_OK.slice(0, 2), job("smoke-test-binaries (macos-latest)", "completed", "cancelled"), ...BUILD_OK.slice(3)];
		const run = finalize({ buildJobs, publishJobs: [job("release", "completed", "success")], npmHas: true });
		assert.equal(run.result.status, 1, run.output);
		assert.deepEqual([...run.did("release edit"), ...run.did("release delete"), ...run.did("issue create")], []);
		assert.match(run.output, /binary smoke ended 'unfinished'/);
	});

	it("both halves succeeded: publishes the draft", () => {
		const run = finalize({ publishJobs: [job("release", "completed", "success"), job("verify-npm-readback", "completed", "success")] });
		assert.equal(run.result.status, 0, run.output);
		assert.deepEqual(run.did("release edit"), ["release edit v2026.11.16-1 --draft=false"]);
	});

	it("a second finalize after the release went public repeats nothing", () => {
		const run = finalize({ publishJobs: [job("release", "completed", "success"), job("verify-npm-readback", "completed", "success")], isDraft: "false" });
		assert.equal(run.result.status, 0, run.output);
		assert.deepEqual(run.did("release edit"), []);
	});

	it("smoke failed after npm published: opens the rollback issue once and fails", () => {
		// The smoke failed on a re-run: the issue script reads that attempt's jobs (the fake gh serves only attempt 2)
		// and links the Build Binaries run.
		// Staging ran beside the smoke and succeeded (senpi#3457): the draft stays private.
		const failed = [...BUILD_OK.slice(0, 2), job("smoke-test-binaries (macos-latest)", "completed", "failure"), BUILD_OK[3], job("stage-github-release", "completed", "success")].map((entry) => ({ ...entry, run_attempt: 2 }));
		const run = finalize({ buildJobs: failed, publishJobs: [job("release", "completed", "success")] });
		assert.equal(run.result.status, 1, run.output);
		assert.equal(run.did("issue create").length, 1);
		assert.ok(run.issueBody().includes("https://github.com/o/r/actions/runs/11"), run.issueBody());
		assert.deepEqual(run.did("release"), []);
		const title = "Release 2026.11.16-1: standalone-binary smoke failed on macos-latest after npm published it";
		const again = finalize({ buildJobs: failed, publishJobs: [job("release", "completed", "success")], existingTitle: title });
		assert.equal(again.result.status, 1, again.output);
		assert.deepEqual(again.did("issue create"), []);
	});

	it("npm failed while its run still finalizes: deletes the draft npm does not have", () => {
		const run = finalize({ publishJobs: [job("release", "completed", "failure")], publishStatus: "in_progress" });
		assert.equal(run.result.status, 1, run.output);
		assert.deepEqual(run.did("release delete"), ["release delete v2026.11.16-1 --yes"]);
	});

	it("staging failed after npm published: keeps the draft npm already has and fails", () => {
		const buildJobs = [...BUILD_OK.slice(0, 4), job("stage-github-release", "completed", "failure")];
		const run = finalize({ buildJobs, publishJobs: [job("release", "completed", "success")], npmHas: true });
		assert.equal(run.result.status, 1, run.output);
		assert.deepEqual([...run.did("release delete"), ...run.did("release edit")], []);
		assert.match(run.output, /npm already has/);
	});

	it("Build Binaries side, the dispatch failed: runs the cleanup at once", () => {
		const run = finalize({ env: { DISPATCH_RESULT: "failure", PUBLISH_RUN_ID: "" } });
		assert.equal(run.result.status, 1, run.output);
		assert.ok(!run.calls.some((call) => call.includes("runs/22")), "no publish run to read");
		// Two queries before deleting: no dispatch still in flight, and (senpi#7469) no publish-only run of the version
		// succeeded, which matters exactly here, where the run id is unknown.
		const lists = run.did("run list");
		assert.equal(lists.length, 2, run.calls.join("\n"));
		assert.ok(lists.some((call) => call.includes("--json status")), run.calls.join("\n"));
		assert.ok(lists.some((call) => call.includes("displayTitle")), run.calls.join("\n"));
		assert.deepEqual(run.did("release delete"), ["release delete v2026.11.16-1 --yes"]);
	});
});
