#!/usr/bin/env node
// Classifies staged paths for .husky/pre-commit (senpi#8893) so docs-only and changelog-fragment commits
// skip full typecheck/lint while any source, script, config, lock, or bundled markdown path runs full check:fix.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { FRAGMENT_README, fragmentPr, isFragmentPath, parseFragment } from "./changes-fragments.mjs";

const DOCS_ONLY_PATTERNS = [
	/^changes\/unreleased\/(?:[1-9]\d*|README)\.md$/,
	/^docs\/.+\.md$/,
	/^packages\/[^/]+\/docs\/.+\.md$/,
	/^\.github\/.+\.md$/,
	/^[^/]+\.md$/,
	/^(?:.+\/)?(?:changes|AGENTS|CHANGELOG|README)\.md$/,
];

/** True only for markdown paths that no code, bundle, lock, or type check reads. */
export function isDocsOnlyPath(filePath) {
	if (typeof filePath !== "string" || filePath.length === 0) return false;
	const normalized = filePath.replaceAll("\\", "/");
	if (normalized.startsWith("/") || normalized.split("/").includes("..")) return false;
	return DOCS_ONLY_PATTERNS.some((pattern) => pattern.test(normalized));
}

/** Parses NUL-separated output from `git diff --cached --name-only -z` without splitting on spaces. */
export function parseNullSeparatedPaths(output) {
	if (typeof output !== "string" || output.length === 0) return [];
	return output.split("\0").filter((entry) => entry.length > 0);
}

/**
 * Classifies staged paths into `"docs-only"` or `"full"`.
 * Empty, malformed, or mixed sets always fall back safely to `"full"`.
 */
export function classifyPreCommitScope(stagedPaths) {
	if (!Array.isArray(stagedPaths) || stagedPaths.length === 0) return "full";
	return stagedPaths.every(isDocsOnlyPath) ? "docs-only" : "full";
}

/** Validates every added/modified staged `changes/unreleased/<pr>.md` fragment. */
export function validateStagedFragments(stagedPaths, readStagedFile) {
	const errors = [];
	for (const filePath of stagedPaths) {
		if (!isFragmentPath(filePath) || filePath === FRAGMENT_README) continue;
		const pr = fragmentPr(filePath);
		if (pr === undefined) {
			errors.push(`${filePath}: a fragment must be named changes/unreleased/<pr-number>.md`);
			continue;
		}
		const content = readStagedFile(filePath);
		if (content === undefined) continue;
		const { reasons } = parseFragment(content);
		if (reasons.length > 0) errors.push(`${filePath}: ${reasons.join("; ")}`);
	}
	return errors;
}

function readGitStagedPaths(filter) {
	const args = ["diff", "--cached", "--name-only", "-z"];
	if (filter) args.push(`--diff-filter=${filter}`);
	const stdout = execFileSync("git", args, { encoding: "utf8" });
	return parseNullSeparatedPaths(stdout);
}

function readGitStagedBlob(filePath) {
	try {
		return execFileSync("git", ["show", `:${filePath}`], { encoding: "utf8" });
	} catch {
		return undefined;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const mode = process.argv[2];
	if (mode === "--staged") {
		const staged = readGitStagedPaths();
		process.stdout.write(`${classifyPreCommitScope(staged)}\n`);
	} else if (mode === "--validate-fragments") {
		const staged = readGitStagedPaths("ACMR");
		const errors = validateStagedFragments(staged, readGitStagedBlob);
		if (errors.length > 0) {
			for (const error of errors) process.stderr.write(`pre-commit fragment error: ${error}\n`);
			process.exitCode = 1;
		}
	} else if (mode === "--restage") {
		const staged = readGitStagedPaths("ACMR").filter((filePath) => existsSync(filePath));
		if (staged.length > 0) execFileSync("git", ["add", "--", ...staged], { stdio: "inherit" });
	} else {
		process.stderr.write("usage: node scripts/pre-commit-scope.mjs [--staged|--validate-fragments|--restage]\n");
		process.exitCode = 2;
	}
}
