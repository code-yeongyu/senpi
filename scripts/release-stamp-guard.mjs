#!/usr/bin/env node

// Check the fetched tag and branch before the push step. The branch also carries
// the next-cycle changelogs and can include a merge of newer main commits.
import { execFileSync } from "node:child_process";
import { CHANGELOGS } from "./release-changelog.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trimEnd();
const { BASE_SHA, PINNED_SHA, HOTFIX_BASE, HOTFIX_PARENT, TAG_COMMIT, COMMIT } = process.env;
const parent = HOTFIX_BASE ? HOTFIX_PARENT : BASE_SHA;
if (![parent, TAG_COMMIT, COMMIT].every(sha => /^[a-f0-9]{40}$/.test(sha ?? ""))) throw new Error("Missing release commit or parent");
if (PINNED_SHA && PINNED_SHA !== parent) throw new Error("The pinned SHA must match the preflight parent");
if (HOTFIX_BASE) {
	// The approved picks and release tooling are applied before stamping.
	git("merge-base", "--is-ancestor", `refs/tags/${HOTFIX_BASE}^{commit}`, parent);
}
if (git("show", "-s", "--format=%P", TAG_COMMIT) !== parent) throw new Error(`Expected a single release parent ${parent}`);
git("merge-base", "--is-ancestor", TAG_COMMIT, COMMIT);

function checkReleaseFiles(base, head) {
	const changes = git("diff", "--name-status", "-z", "--no-renames", base, head, "--").split("\0");
	for (let i = 0; i < changes.length - 1; i += 2) {
		const status = changes[i];
		const path = changes[i + 1];
		if (status === "D" && /^changes\/unreleased\/\d+\.md$/.test(path)) continue;
		if (status === "M" && (
			CHANGELOGS.includes(path) || /(^|\/)changes\.md$/.test(path) ||
			/^(bun\.lock|package-lock\.json|packages\/coding-agent\/install-lock\/package(-lock)?\.json)$/.test(path) ||
			/^packages\/(session-backends\/)?[^/]+\/package\.json$/.test(path)
		)) continue;
		throw new Error(`Unexpected release change: ${status} ${path}`);
	}
}

checkReleaseFiles(parent, TAG_COMMIT);
const branchBase = HOTFIX_BASE ? parent : git("merge-base", COMMIT, "origin/main");
checkReleaseFiles(branchBase, COMMIT);
console.log(`Checked release ${TAG_COMMIT} on ${parent} and branch tip ${COMMIT}`);
