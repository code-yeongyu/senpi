#!/usr/bin/env node
// senpi#9378 (linked #9326): an open auto-revert pull request must disable auto-merge and close itself when main CI
// returns green on a descendant of the revert target or when a fix-forward commit lands on main after it. Every case
// runs on fake git/gh and the real workflow file; nothing reaches the network.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { autoRevert } from "./auto-revert.mjs";
import { reconcileAutoReverts } from "./auto-revert-reconcile.mjs";
import { evaluateStaleness, parseRevertTarget } from "./auto-revert-staleness.mjs";

const REPO = "code-yeongyu/senpi";
const GREEN_BASE = "1".repeat(40);
const CULPRIT = "a".repeat(40);
const UNRELATED = "b".repeat(40);
const FIX_FORWARD = "c".repeat(40);
const PARENT = "0".repeat(40);
const SIDE = "9".repeat(40);

function logRecord(sha, parents, subject, body = "") {
	return `${sha}\x1f${parents}\x1f${subject}\x1f${body}\x1e`;
}

function makeFakeIo({
	mainRecords,
	redRecords,
	runs = [],
	openPrs = [],
	existingPrs = [],
	filesBySha = {},
	revertedOnMain = false,
	fail = [],
} = {}) {
	const calls = [];
	const record = (tool) => (args) => {
		calls.push([tool, ...args]);
		const key = `${tool} ${args.slice(0, 2).join(" ")}`;
		if (fail.includes(key)) throw new Error(`${key} failed`);
		if (tool === "git" && args[0] === "log" && args[1] === "--first-parent") {
			const ref = args.at(-1);
			return ref === "origin/main" ? mainRecords.join("") : (redRecords ?? mainRecords).join("");
		}
		if (tool === "git" && args[0] === "log" && args.includes("--grep")) {
			return revertedOnMain ? "f".repeat(40) : "";
		}
		if (tool === "git" && args[0] === "diff" && args[1] === "--name-only") {
			const sha = args.at(-1);
			return (filesBySha[sha] ?? []).join("\n");
		}
		if (tool === "gh" && args[0] === "api") {
			return JSON.stringify({ workflow_runs: runs });
		}
		if (tool === "gh" && args[0] === "pr" && args[1] === "list") {
			if (args.includes("--label")) return JSON.stringify(openPrs);
			return JSON.stringify(existingPrs);
		}
		if (tool === "gh" && args[0] === "pr" && args[1] === "create") {
			return `https://github.com/${REPO}/pull/9373\n`;
		}
		return "";
	};
	return { calls, io: { git: record("git"), gh: record("gh"), log: () => {} } };
}

describe("parseRevertTarget (senpi#9378)", () => {
	it("extracts target sha, culprit PR, and red sha from an auto-revert PR", () => {
		const target = parseRevertTarget({
			number: 9373,
			headRefName: `auto-revert/${CULPRIT}`,
			title: "Revert #9372: main CI went red after it",
			body: `Automatic revert of #9372 (${CULPRIT}).\n\nThe CI run on main for ${CULPRIT} is red: https://github.com/${REPO}/actions/runs/50816384566`,
		});
		assert.deepEqual(target, { targetSha: CULPRIT, culpritPr: 9372, redSha: CULPRIT });
	});

	it("returns null for non-auto-revert branches", () => {
		assert.equal(parseRevertTarget({ number: 1, headRefName: "fix/something", title: "fix", body: "" }), null);
	});
});

describe("reconcileAutoReverts (senpi#9378)", () => {
	it("closes an opened revert PR and disables auto-merge when main CI returns green instead of merging it", () => {
		const redRunUrl = `https://github.com/${REPO}/actions/runs/50816384566`;
		const greenRunUrl = `https://github.com/${REPO}/actions/runs/50833763874`;

		// Step 1: red main CI opens revert PR #9373 with auto-merge enabled.
		const openFixture = makeFakeIo({
			mainRecords: [
				logRecord(CULPRIT, `${GREEN_BASE} ${SIDE}`, "Merge pull request #9372 from code-yeongyu/fix/e30"),
				logRecord(GREEN_BASE, PARENT, "Merge pull request #9344 from code-yeongyu/fix/ci"),
			],
			runs: [
				{ head_sha: CULPRIT, status: "completed", conclusion: "failure", html_url: redRunUrl },
				{ head_sha: GREEN_BASE, status: "completed", conclusion: "success", html_url: `https://github.com/${REPO}/actions/runs/1` },
			],
		});
		const opened = autoRevert({ RED_SHA: CULPRIT, RUN_URL: redRunUrl, GITHUB_REPOSITORY: REPO }, openFixture.io);
		assert.equal(opened.outcome, "opened");
		assert.equal(opened.url, `https://github.com/${REPO}/pull/9373`);

		// Step 2: main returns green on a descendant commit -> reconciler disables auto-merge and closes #9373.
		const reconcileFixture = makeFakeIo({
			mainRecords: [
				logRecord(FIX_FORWARD, `${CULPRIT} ${SIDE}`, "Merge pull request #9374 from code-yeongyu/fix/unrelated-dir", "update green"),
				logRecord(CULPRIT, `${GREEN_BASE} ${SIDE}`, "Merge pull request #9372 from code-yeongyu/fix/e30"),
				logRecord(GREEN_BASE, PARENT, "Merge pull request #9344 from code-yeongyu/fix/ci"),
			],
			runs: [
				{ head_sha: FIX_FORWARD, status: "completed", conclusion: "success", html_url: greenRunUrl },
				{ head_sha: CULPRIT, status: "completed", conclusion: "failure", html_url: redRunUrl },
			],
			openPrs: [{
				number: 9373,
				url: `https://github.com/${REPO}/pull/9373`,
				title: "Revert #9372: main CI went red after it",
				headRefName: `auto-revert/${CULPRIT}`,
				body: `Automatic revert of #9372 (${CULPRIT}).\n\nThe CI run on main for ${CULPRIT} is red: ${redRunUrl}`,
				autoMergeRequest: { enabledAt: "2026-12-21T14:24:52Z" },
			}],
		});
		const res = reconcileAutoReverts({ GITHUB_REPOSITORY: REPO, GREEN_SHA: FIX_FORWARD, RUN_URL: greenRunUrl }, reconcileFixture.io);
		assert.equal(res.closed.length, 1);
		assert.equal(res.closed[0].number, 9373);
		assert.equal(res.closed[0].kind, "main_green");

		const prWrites = reconcileFixture.calls.filter(([tool, a, b]) => tool === "gh" && a === "pr" && ["merge", "close"].includes(b));
		assert.deepEqual(prWrites.map((c) => c.slice(0, 4)), [
			["gh", "pr", "merge", "9373"],
			["gh", "pr", "close", "9373"],
		]);
		assert.ok(prWrites[0].includes("--disable-auto"), "must disable auto-merge before closing");
		assert.ok(!prWrites[0].includes("--auto"), "must not enable or execute merge");
		const closeComment = prWrites[1][prWrites[1].indexOf("--comment") + 1];
		assert.match(closeComment, new RegExp(FIX_FORWARD.slice(0, 12)));
		assert.match(closeComment, new RegExp(greenRunUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	});

	it("keeps open revert PR on an unrelated merge (#9369) and closes it when a fix-forward lands (#9374)", () => {
		const openPr = {
			number: 9373,
			url: `https://github.com/${REPO}/pull/9373`,
			title: "Revert #9372: main CI went red after it",
			headRefName: `auto-revert/${CULPRIT}`,
			body: `Automatic revert of #9372 (${CULPRIT}).`,
			autoMergeRequest: { enabledAt: "2026-12-21T14:24:52Z" },
		};
		const filesBySha = {
			[CULPRIT]: [
				"packages/ai/src/api/openai-completions.ts",
				".agents/skills/senpi-qa/scenarios/fused-equivalence/golden/darwin-arm64/E01.json",
				"changes/unreleased/9372.md",
			],
			[UNRELATED]: [
				"packages/coding-agent/src/runtime-snapshot/prepare-child.ts",
				"changes/unreleased/9369.md",
			],
			[FIX_FORWARD]: [
				".agents/skills/senpi-qa/scenarios/fused-equivalence/golden/darwin-arm64/E29.json",
			],
		};

		// Unrelated PR #9369 landed: must keep #9373 open.
		const unrelatedFixture = makeFakeIo({
			mainRecords: [
				logRecord(UNRELATED, `${CULPRIT} ${SIDE}`, "Merge pull request #9369 from code-yeongyu/fix/cold-pty", "fix(coding-agent): bind prepare-child lifetime"),
				logRecord(CULPRIT, `${GREEN_BASE} ${SIDE}`, "Merge pull request #9372 from code-yeongyu/fix/e30"),
			],
			runs: [{ head_sha: CULPRIT, status: "completed", conclusion: "failure" }],
			openPrs: [openPr],
			filesBySha,
		});
		const keptRes = reconcileAutoReverts({ GITHUB_REPOSITORY: REPO }, unrelatedFixture.io);
		assert.equal(keptRes.closed.length, 0);
		assert.equal(keptRes.kept.length, 1);

		// Fix-forward #9374 landed and names #9372 in its title: disables auto-merge and closes #9373.
		const fixForwardFixture = makeFakeIo({
			mainRecords: [
				logRecord(FIX_FORWARD, `${UNRELATED} ${SIDE}`, "Merge pull request #9374 from code-yeongyu/fix/e29-golden", "test(qa): drop stream scratch keys from remaining EQ goldens (main red after #9372)"),
				logRecord(UNRELATED, `${CULPRIT} ${SIDE}`, "Merge pull request #9369 from code-yeongyu/fix/cold-pty"),
				logRecord(CULPRIT, `${GREEN_BASE} ${SIDE}`, "Merge pull request #9372 from code-yeongyu/fix/e30"),
			],
			runs: [{ head_sha: CULPRIT, status: "completed", conclusion: "failure" }],
			openPrs: [openPr],
			filesBySha,
		});
		const closedRes = reconcileAutoReverts({ GITHUB_REPOSITORY: REPO }, fixForwardFixture.io);
		assert.equal(closedRes.closed.length, 1);
		assert.equal(closedRes.closed[0].kind, "fix_forward");
		const closeCall = fixForwardFixture.calls.find(([t, a, b]) => t === "gh" && a === "pr" && b === "close");
		assert.match(closeCall[closeCall.indexOf("--comment") + 1], new RegExp(FIX_FORWARD.slice(0, 12)));
	});

	it("keeps a revert PR open when a later merge only shares a directory with the culprit (senpi#9478)", () => {
		const fixture = makeFakeIo({
			mainRecords: [
				logRecord(UNRELATED, `${CULPRIT} ${SIDE}`, "Merge pull request #9476 from code-yeongyu/fix/9474-kill-bash-arm64"),
				logRecord(CULPRIT, `${GREEN_BASE} ${SIDE}`, "Merge pull request #9429 from code-yeongyu/fix/release-preflight-any-red"),
			],
			runs: [{ head_sha: CULPRIT, status: "completed", conclusion: "failure" }],
			openPrs: [{
				number: 9475,
				url: `https://github.com/${REPO}/pull/9475`,
				title: "Revert #9429: main CI went red after it",
				headRefName: `auto-revert/${CULPRIT}`,
				body: `Automatic revert of #9429 (${CULPRIT}).`,
				autoMergeRequest: null,
			}],
			filesBySha: {
				[CULPRIT]: [
					".senpi/skills/release.md",
					"changes/unreleased/9429.md",
					"scripts/release-test-gate.mjs",
					"scripts/release-test-gate.test.mjs",
				],
				[UNRELATED]: [
					"changes/unreleased/9476.md",
					"packages/pty/runtime/windows-process-tree.mjs",
					"scripts/windows-process-tree.test.mjs",
				],
			},
		});
		const res = reconcileAutoReverts({ GITHUB_REPOSITORY: REPO }, fixture.io);
		assert.deepEqual(res.closed, []);
		assert.deepEqual(res.kept.map((pr) => pr.number), [9475]);
		assert.equal(fixture.calls.some(([tool, a, b]) => tool === "gh" && a === "pr" && b === "close"), false);
	});

	it("matches a later commit that changes a file of the culprit, but not one that shares only a change log with it", () => {
		const decide = (commitPaths) =>
			evaluateStaleness({
				targetSha: CULPRIT,
				culpritPr: 9372,
				revertPr: 9373,
				mainHistory: [
					{ sha: FIX_FORWARD, parents: [CULPRIT, SIDE], subject: "Merge pull request #9374 from code-yeongyu/fix/x", body: "" },
					{ sha: CULPRIT, parents: [GREEN_BASE, SIDE], subject: "Merge pull request #9372 from code-yeongyu/fix/e30", body: "" },
				],
				latestRuns: { [CULPRIT]: { conclusion: "failure", html_url: null } },
				targetPaths: ["packages/ai/src/api/openai-completions.ts", "packages/ai/CHANGELOG.md"],
				pathsBySha: { [FIX_FORWARD]: commitPaths },
			});
		const match = decide(["packages/ai/src/other.ts", "packages/ai/src/api/openai-completions.ts"]);
		assert.equal(match.kind, "fix_forward");
		assert.equal(match.detail, "touches packages/ai/src/api/openai-completions.ts");
		assert.equal(decide(["packages/ai/CHANGELOG.md"]).stale, false);
	});

	it("matches a fix-forward commit that explicitly references the culprit PR even with disjoint paths", () => {
		const staleness = evaluateStaleness({
			targetSha: CULPRIT,
			culpritPr: 9372,
			revertPr: 9373,
			mainHistory: [
				{ sha: FIX_FORWARD, parents: [CULPRIT, SIDE], subject: "Merge pull request #9374 from code-yeongyu/fix/forward", body: "fix-forward for #9372" },
				{ sha: CULPRIT, parents: [GREEN_BASE, SIDE], subject: "Merge pull request #9372 from code-yeongyu/fix/e30", body: "" },
			],
			latestRuns: { [CULPRIT]: { conclusion: "failure", html_url: null } },
			targetPaths: ["packages/ai/src/api/openai-completions.ts"],
			pathsBySha: { [FIX_FORWARD]: ["packages/coding-agent/src/other.ts"] },
		});
		assert.equal(staleness.stale, true);
		assert.equal(staleness.kind, "fix_forward");
	});

	it("skips opening a new revert PR when main CI already returned green after the red commit", () => {
		const greenRunUrl = `https://github.com/${REPO}/actions/runs/50833763874`;
		const fixture = makeFakeIo({
			mainRecords: [
				logRecord(FIX_FORWARD, `${CULPRIT} ${SIDE}`, "Merge pull request #9374 from code-yeongyu/fix/e29"),
				logRecord(CULPRIT, `${GREEN_BASE} ${SIDE}`, "Merge pull request #9372 from code-yeongyu/fix/e30"),
				logRecord(GREEN_BASE, PARENT, "Merge pull request #9344 from code-yeongyu/fix/ci"),
			],
			redRecords: [
				logRecord(CULPRIT, `${GREEN_BASE} ${SIDE}`, "Merge pull request #9372 from code-yeongyu/fix/e30"),
				logRecord(GREEN_BASE, PARENT, "Merge pull request #9344 from code-yeongyu/fix/ci"),
			],
			runs: [
				{ head_sha: FIX_FORWARD, status: "completed", conclusion: "success", html_url: greenRunUrl },
				{ head_sha: CULPRIT, status: "completed", conclusion: "failure" },
				{ head_sha: GREEN_BASE, status: "completed", conclusion: "success" },
			],
		});
		const res = autoRevert({ RED_SHA: CULPRIT, RUN_URL: `https://github.com/${REPO}/actions/runs/10`, GITHUB_REPOSITORY: REPO }, fixture.io);
		assert.equal(res.outcome, "skipped");
		assert.match(res.reason, /already green/i);
		assert.equal(fixture.calls.some(([t, a, b]) => t === "gh" && a === "pr" && b === "create"), false);
	});
});

describe("auto-revert.yml workflow wiring (senpi#9378)", () => {
	it("triggers reconciliation on push to main and on successful main CI workflow_run", () => {
		const workflow = parse(readFileSync(new URL("../.github/workflows/auto-revert.yml", import.meta.url), "utf8"));
		assert.deepEqual(workflow.on.push?.branches, ["main"], "must trigger on push to main for fix-forward commits");
		assert.deepEqual(workflow.on.workflow_run?.workflows, ["CI"]);
		const reconcile = workflow.jobs?.reconcile;
		assert.ok(reconcile, "must define a reconcile job to close stale auto-revert PRs");
		assert.match(reconcile.if, /github\.event_name == 'push'/);
		assert.match(reconcile.if, /workflow_run\.conclusion == 'success'/);
		assert.ok(
			reconcile.steps.some((step) => typeof step.run === "string" && step.run.includes("scripts/auto-revert-reconcile.mjs")),
			"reconcile job must run scripts/auto-revert-reconcile.mjs",
		);
	});
});
