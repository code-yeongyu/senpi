#!/usr/bin/env node
// senpi#9378 (linked #9326): reconciles open auto-revert pull requests against current origin/main and main CI runs.
// When main CI has returned green on the revert target or any descendant, or when a fix-forward commit has landed on
// main after the revert target, this disables auto-merge first and closes the stale revert PR with a comment naming
// the green run or fix-forward commit.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { evaluateStaleness, latestMainRuns, parseMainHistory, parseRevertTarget, SHA_RE } from "./auto-revert-staleness.mjs";

const BRANCH_PREFIX = "auto-revert/";
const LABEL = "auto-revert";
const HISTORY_LIMIT = 60;

export function loadMainHistory(io) {
	return parseMainHistory(io.git(["log", "--first-parent", `-n${HISTORY_LIMIT}`, "--format=%H%x1f%P%x1f%s%x1f%b%x1e", "origin/main"]));
}

export function changedFilesForCommit(sha, io, cache = new Map()) {
	if (cache.has(sha)) return cache.get(sha);
	let files = [];
	try {
		files = io.git(["diff", "--name-only", `${sha}^1`, sha]).trim().split("\n").filter(Boolean);
	} catch {
		files = [];
	}
	cache.set(sha, files);
	return files;
}

export function isAncestorOfMain(sha, io) {
	try {
		io.git(["merge-base", "--is-ancestor", sha, "origin/main"]);
		return true;
	} catch {
		return false;
	}
}

function closeComment(staleness, target) {
	return [
		`Closing stale auto-revert of ${target.culpritPr ? `#${target.culpritPr} ` : ""}(${target.targetSha.slice(0, 12)}): ${staleness.reason}.`,
		"",
		"Auto-merge has been disabled so this revert cannot land on top of a recovered or fixed-forward main.",
	].join("\n");
}

/**
 * Inspect every open auto-revert PR; disable auto-merge and close any PR superseded by green main CI or a fix-forward.
 * @param {{ GITHUB_REPOSITORY?: string, GREEN_SHA?: string, RUN_URL?: string }} env
 * @param {{ git: (args: string[]) => string, gh: (args: string[]) => string, log: (line: string) => void }} io
 */
export function reconcileAutoReverts(env, io) {
	const repo = env.GITHUB_REPOSITORY ?? "";
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`GITHUB_REPOSITORY must be owner/name, got ${JSON.stringify(repo)}`);

	const openPrs = JSON.parse(io.gh([
		"pr", "list", "--repo", repo, "--label", LABEL, "--state", "open",
		"--json", "number,url,title,headRefName,body,autoMergeRequest",
	]));
	if (openPrs.length === 0) {
		io.log("auto-revert-reconcile: no open auto-revert pull requests");
		return { checked: 0, closed: [], kept: [] };
	}

	const mainHistory = loadMainHistory(io);
	const runs = JSON.parse(io.gh(["api", `repos/${repo}/actions/workflows/ci.yml/runs?branch=main&status=completed&per_page=100`])).workflow_runs ?? [];
	const latestRuns = latestMainRuns(runs);
	if (SHA_RE.test(env.GREEN_SHA ?? "")) {
		latestRuns[env.GREEN_SHA] = { conclusion: "success", html_url: env.RUN_URL || latestRuns[env.GREEN_SHA]?.html_url || null };
	}

	const fileCache = new Map();
	const closed = [];
	const kept = [];

	for (const pr of openPrs) {
		const target = parseRevertTarget(pr);
		if (!target || !pr.headRefName?.startsWith(BRANCH_PREFIX)) continue;

		const targetIdx = mainHistory.findIndex((commit) => commit.sha === target.targetSha);
		const isAncestor = targetIdx !== -1 || isAncestorOfMain(target.targetSha, io);
		const strictlyAfter = targetIdx === -1 ? (isAncestor ? mainHistory : []) : mainHistory.slice(0, targetIdx);
		const revertedOnMain = io.git(["log", "--format=%H", "--grep", `This reverts commit ${target.targetSha}`, "origin/main"]).trim() !== "";

		let staleness = evaluateStaleness({
			targetSha: target.targetSha,
			culpritPr: target.culpritPr,
			revertPr: pr.number,
			mainHistory,
			latestRuns,
			isAncestor,
			revertedOnMain,
		});
		if (!staleness.stale && strictlyAfter.length > 0) {
			const targetPaths = changedFilesForCommit(target.targetSha, io, fileCache);
			const pathsBySha = Object.fromEntries(strictlyAfter.map((c) => [c.sha, changedFilesForCommit(c.sha, io, fileCache)]));
			staleness = evaluateStaleness({
				targetSha: target.targetSha,
				culpritPr: target.culpritPr,
				revertPr: pr.number,
				mainHistory,
				latestRuns,
				targetPaths,
				pathsBySha,
				isAncestor,
				revertedOnMain,
			});
		}

		if (!staleness.stale) {
			io.log(`auto-revert-reconcile: keeping #${pr.number} (${target.targetSha.slice(0, 12)})`);
			kept.push({ number: pr.number, url: pr.url, targetSha: target.targetSha });
			continue;
		}

		try {
			io.gh(["pr", "merge", String(pr.number), "--repo", repo, "--disable-auto"]);
		} catch (error) {
			io.log(`auto-revert-reconcile: --disable-auto on #${pr.number} ignored (${error instanceof Error ? error.message : String(error)})`);
		}
		io.gh(["pr", "close", String(pr.number), "--repo", repo, "--comment", closeComment(staleness, target)]);
		io.log(`auto-revert-reconcile: closed #${pr.number} (${staleness.kind}): ${staleness.reason}`);
		closed.push({ number: pr.number, url: pr.url, kind: staleness.kind, reason: staleness.reason });
	}

	return { checked: openPrs.length, closed, kept };
}

function command(name) {
	return (args) => execFileSync(name, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const result = reconcileAutoReverts(process.env, { git: command("git"), gh: command("gh"), log: (line) => console.log(line) });
		if (process.env.GITHUB_STEP_SUMMARY) {
			appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
				"## Auto-revert reconcile",
				"",
				"| Metric | Value |",
				"| --- | --- |",
				`| Open auto-revert PRs checked | ${result.checked} |`,
				`| Closed | ${result.closed.length} |`,
				`| Kept | ${result.kept.length} |`,
				"",
				...result.closed.map((item) => `- Closed #${item.number} (${item.kind}): ${item.reason}`),
				"",
			].join("\n"));
		}
	} catch (error) {
		console.error(`auto-revert-reconcile: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
