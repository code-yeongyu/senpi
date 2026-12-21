// senpi#9378 (linked #9326): pure staleness decision logic for auto-revert pull requests.
// Decides whether an auto-revert target has been superseded by a green main CI run, an existing revert on main, or a
// fix-forward commit landing on main after the revert target.

import { dirname } from "node:path";

export const SHA_RE = /^[0-9a-f]{40}$/;

const AUTO_REVERT_HEAD_RE = /^auto-revert\/([0-9a-f]{40})$/;
const REVERT_TITLE_RE = /^Revert #(\d+):/;
const REVERT_BODY_CULPRIT_RE = /^Automatic revert of #(\d+) \(([0-9a-f]{40})\)/m;
const REVERT_BODY_RED_RE = /The CI run on main for ([0-9a-f]{40}) is red:/;
const MERGE_AUTO_REVERT_RE = /^Merge pull request #\d+ from [^\s/]+\/auto-revert\//;
const HOUSEKEEPING_SUBJECT_RE = /^(?:release: v|Add \[Unreleased\] section|Merge remote-tracking branch )/;
const IGNORED_OVERLAP_RE = /^(?:changes\/unreleased\/|(?:.*\/)?(?:changes\.md|CHANGELOG\.md)$)/;

/** Parse git first-parent log output (either `\x1e`-delimited with body or legacy `\n`-delimited 3-field lines). */
export function parseMainHistory(raw) {
	if (!raw) return [];
	if (raw.includes("\x1e")) {
		return raw
			.split("\x1e")
			.map((record) => record.replace(/^\n+|\n+$/g, ""))
			.filter(Boolean)
			.map((record) => {
				const [sha, parents = "", subject = "", ...rest] = record.split("\x1f");
				return { sha, parents: parents.split(" ").filter(Boolean), subject, body: rest.join("\x1f").trim() };
			});
	}
	return raw
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [sha, parents = "", subject = ""] = line.split("\x1f");
			return { sha, parents: parents.split(" ").filter(Boolean), subject, body: "" };
		});
}

/** The newest settled ("success" | "failure") main CI run per head sha, from workflow_runs listed newest first. */
export function latestMainRuns(runs) {
	const latest = {};
	for (const run of runs) {
		if (run.status !== "completed" || !["success", "failure"].includes(run.conclusion)) continue;
		latest[run.head_sha] ??= { conclusion: run.conclusion, html_url: run.html_url ?? null };
	}
	return latest;
}

/** Extract the reverted commit sha, original culprit PR number, and red sha from an auto-revert PR record. */
export function parseRevertTarget(pr) {
	const headMatch = AUTO_REVERT_HEAD_RE.exec(pr.headRefName ?? "");
	if (!headMatch) return null;
	const targetSha = headMatch[1];
	const body = pr.body ?? "";
	const bodyCulprit = REVERT_BODY_CULPRIT_RE.exec(body);
	const titleCulprit = REVERT_TITLE_RE.exec(pr.title ?? "");
	const culpritPr = bodyCulprit ? Number(bodyCulprit[1]) : titleCulprit ? Number(titleCulprit[1]) : null;
	const redSha = REVERT_BODY_RED_RE.exec(body)?.[1] ?? targetSha;
	return { targetSha, culpritPr, redSha };
}

function areaKeys(paths) {
	const files = new Set();
	const dirs = new Set();
	for (const file of paths ?? []) {
		if (!file || IGNORED_OVERLAP_RE.test(file)) continue;
		files.add(file);
		const dir = dirname(file);
		if (dir && dir !== ".") dirs.add(dir);
	}
	return { files, dirs };
}

/** Decide whether a later commit on main is a fix-forward for the revert target. */
export function isFixForwardCommit({ commit, targetSha, culpritPr, revertPr, targetPaths = [], commitPaths = [] }) {
	const subject = commit.subject ?? "";
	if (subject.startsWith('Revert "') || MERGE_AUTO_REVERT_RE.test(subject) || HOUSEKEEPING_SUBJECT_RE.test(subject)) {
		return null;
	}
	const text = `${subject}\n${commit.body ?? ""}`;
	if (culpritPr && new RegExp(`#${culpritPr}\\b`).test(text)) {
		return { matched: true, detail: `references culprit PR #${culpritPr}` };
	}
	if (revertPr && new RegExp(`#${revertPr}\\b`).test(text)) {
		return { matched: true, detail: `references revert PR #${revertPr}` };
	}
	if (SHA_RE.test(targetSha) && new RegExp(`\\b${targetSha.slice(0, 7)}[0-9a-f]{0,33}\\b`, "i").test(text)) {
		return { matched: true, detail: `references culprit commit ${targetSha.slice(0, 12)}` };
	}
	if (/\bfix[- ]forward\b/i.test(text)) {
		return { matched: true, detail: "marked as fix-forward" };
	}
	const targetArea = areaKeys(targetPaths);
	const commitArea = areaKeys(commitPaths);
	for (const file of commitArea.files) {
		if (targetArea.files.has(file)) return { matched: true, detail: `touches ${file}` };
	}
	for (const dir of commitArea.dirs) {
		if (targetArea.dirs.has(dir)) return { matched: true, detail: `touches ${dir}/` };
	}
	return null;
}

/** Decide whether a revert of `targetSha` is now stale because main is green, already reverted, or fixed forward. */
export function evaluateStaleness({
	targetSha,
	culpritPr = null,
	revertPr = null,
	mainHistory,
	latestRuns,
	targetPaths = [],
	pathsBySha = {},
	isAncestor = false,
	revertedOnMain = false,
}) {
	const targetIdx = mainHistory.findIndex((commit) => commit.sha === targetSha);
	if (targetIdx === -1 && !isAncestor) return { stale: false };
	const atOrAfter = targetIdx === -1 ? mainHistory : mainHistory.slice(0, targetIdx + 1);
	const strictlyAfter = targetIdx === -1 ? mainHistory : mainHistory.slice(0, targetIdx);

	for (const commit of atOrAfter) {
		const run = latestRuns[commit.sha];
		if (run?.conclusion === "success") {
			const runSuffix = run.html_url ? ` (${run.html_url})` : "";
			return {
				stale: true,
				kind: "main_green",
				commit,
				run,
				reason: `main CI is already green at ${commit.sha.slice(0, 12)}${runSuffix}`,
			};
		}
	}
	if (revertedOnMain) {
		return { stale: true, kind: "already_reverted", reason: `main already carries a revert of ${targetSha.slice(0, 12)}` };
	}
	for (const commit of strictlyAfter) {
		const match = isFixForwardCommit({
			commit,
			targetSha,
			culpritPr,
			revertPr,
			targetPaths,
			commitPaths: pathsBySha[commit.sha] ?? [],
		});
		if (match) {
			return {
				stale: true,
				kind: "fix_forward",
				commit,
				detail: match.detail,
				reason: `fix-forward commit ${commit.sha.slice(0, 12)} (${commit.subject}) landed on main after ${targetSha.slice(0, 12)} (${match.detail})`,
			};
		}
	}
	return { stale: false };
}
