#!/usr/bin/env node

// Decides whether a pull request runs the fused-equivalence (EQ) job, and which other suites its diff reaches. A pull
// request runs the light checks only (ci.yml platform-scope `heavy`), so EQ runs on it only when this script selects
// it, and the `Check and test` fan-in refuses a skipped EQ run once it was selected (ci-platform-scope.mjs
// `verifyNeeds`).
//
// The selection is a deny-list (senpi#9326): EQ runs every case unless every changed path is one a rule below proves
// cannot change an EQ observation. The earlier allow-list named the prompt-text sources (senpi#8311, senpi#9283) and
// so selected nothing for session, RPC and work-custody code, whose behaviour the goldens record just as closely
// (O6 event stream, O7 transcript): #9311 dropped `payload` from consumed custody records, merged with EQ skipped, and
// main then failed E08, E16 and E20. A path no rule covers runs EQ, so a new source, package or file kind fails closed.
//
//   git diff --no-renames --name-only <base> <head> | node scripts/ci-prompt-eq-scope.mjs select [--base <base>]
//
// writes `cases=` (EQ skipped) or `cases=*` (every case) to GITHUB_OUTPUT, and beside it `coding_agent=true` when the
// pull request changes a path under packages/coding-agent or the source of a package it loads: such a pull request runs
// the coding-agent shards and the workspace tests on its own CI instead of leaving them to the main run (senpi#9070,
// where a new get_protocol_info capability merged green with its list test unchanged and turned main red), and
// `bundled_shell=true` when it reaches the bundled Windows shell (BUNDLED_SHELL_PATHS): the shell runs only on Windows, so
// such a pull request runs its Windows proof before the merge (senpi#9103). `full_ci=true` (a workflow, a scope script, a
// lockfile or an install input) runs everything main runs.

import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/** Every recorded case: fused-equivalence-qa.mjs runs them all when `--cases` is absent. */
export const ALL_EQ_CASES = "*";

/**
 * Workspace packages outside the runtime dependency closure of packages/coding-agent, the CLI every EQ case runs; the
 * EQ harness imports none of them either (ci-prompt-eq-scope.test.mjs derives the closure from the package manifests).
 */
export const EQ_UNREACHED_PACKAGES = ["packages/evals/", "packages/server/", "packages/session-backends/"];

/** The EQ harness, its cases, fixtures and goldens: every path under it reaches EQ, test-shaped names included. */
const EQ_HARNESS_PREFIX = ".agents/";

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const PACKAGE_TEST_DIR = /^packages\/(?:[^/]+\/)+tests?\//;
/** Context files a session loads into its system prompt; never skipped wherever they sit. */
const CONTEXT_FILE = /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/;

/**
 * Why a changed path cannot change an EQ observation, or null when it may.
 * @param {string} path  repo-relative path a pull request changes
 * @returns {string|null}
 */
export function eqSkipReason(path) {
	if (path.startsWith(EQ_HARNESS_PREFIX)) return null;
	if (path.startsWith("changes/") || /(?:^|\/)changes\.md$/.test(path)) return "change record";
	if (!path.includes("/") && path.endsWith(".md") && !CONTEXT_FILE.test(path)) return "repository document";
	if (path.startsWith("docs/") || path.startsWith("specs/")) return "repository document";
	if (TEST_FILE.test(path) || PACKAGE_TEST_DIR.test(path)) return "test";
	if (EQ_UNREACHED_PACKAGES.some((prefix) => path.startsWith(prefix))) return "package EQ does not load";
	return null;
}

/**
 * @param {readonly string[]} paths  repo-relative paths a pull request changes
 * @returns {string}  "" when no path can change an EQ observation, else "*" (every case)
 */
export function selectEqCases(paths) {
	return paths.every((path) => eqSkipReason(path) !== null) ? "" : ALL_EQ_CASES;
}

/** The coding-agent package: a pull request that changes anything under it runs the coding-agent shards (senpi#9070). */
const CODING_AGENT_PREFIX = "packages/coding-agent/";

/**
 * The other workspace packages in packages/coding-agent's runtime dependency closure; a source change in one runs the
 * shards too (ci-prompt-eq-scope.test.mjs fails when this list and the package manifests differ).
 */
export const CODING_AGENT_RUNTIME_PACKAGES = [
	"packages/agent/",
	"packages/ai/",
	"packages/chord/",
	"packages/client/",
	"packages/machine-ops/",
	"packages/protocol/",
	"packages/pty/",
	"packages/realm-registry/",
	"packages/senpi-codemode/",
	"packages/telemetry/",
	"packages/tui/",
];

/** A package's documentation. Markdown under src/ is not: codemode ships its SKILL.md files into the system prompt. */
const PACKAGE_DOC = /^packages\/[^/]+\/(?:docs\/|(?!src\/).*\.mdx?$)/;

/**
 * @param {readonly string[]} paths  repo-relative paths a pull request changes
 * @returns {boolean}  whether any is in the coding-agent package, or is neither test nor document in a package it loads
 */
export function touchesCodingAgent(paths) {
	return paths.some((path) => path.startsWith(CODING_AGENT_PREFIX)
		|| (CODING_AGENT_RUNTIME_PACKAGES.some((prefix) => path.startsWith(prefix))
			&& eqSkipReason(path) === null && !PACKAGE_DOC.test(path)));
}

/** What an install or a locked cargo build resolves from; the QA island's and the examples' own lockfiles are not here. */
const INSTALL_INPUTS = new Set([
	".npmrc", "Cargo.lock", "bun.lock", "package-lock.json", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
]);

/**
 * @param {readonly string[]} paths  repo-relative paths a pull request changes
 * @returns {boolean}  whether any changes CI itself or what it installs, so the pull request runs everything main runs
 */
function needsFullCi(paths) {
	return paths.some((path) => path.startsWith(".github/workflows/") || /^scripts\/ci-[^/]*-scope\.mjs$/.test(path)
		|| INSTALL_INPUTS.has(path) || path.startsWith("packages/coding-agent/install-lock/"));
}

/**
 * What decides which bundled shell a Windows install gets and whether senpi finds and runs it (senpi#9103); a trailing
 * "/" is a directory. Callers that only use the resolved shell are not here, or most of the tools would start a Windows
 * job.
 */
export const BUNDLED_SHELL_PATHS = [
	"native/shell/",
	"packages/coding-agent/package.json",
	"packages/coding-agent/install-lock/package.json",
	"packages/agent/src/harness/env/windows-bash.ts",
	"packages/agent/src/harness/env/shell-config.ts",
	"packages/coding-agent/src/core/resolve-config-command.ts",
	"packages/coding-agent/src/utils/shell.ts",
	"packages/coding-agent/src/utils/windows-bash-shell.ts",
	"packages/coding-agent/src/utils/bundled-shell.ts",
	"packages/coding-agent/src/bun-global-launcher.ts",
	"packages/coding-agent/src/utils/bundled-shell-pin.generated.ts",
	"packages/senpi-codemode/src/extension/kernel-path-env.ts",
	"packages/coding-agent/test/suite/regressions/9094-bundled-shell-windows.test.ts",
	"scripts/vitest-executed-count.mjs",
	"scripts/shell-pin.mjs",
	"scripts/shell-pack.mjs",
	"scripts/shell-artifact-verify.mjs",
	"scripts/stage-bundled-shell.mjs",
	"scripts/generate-senpi-shell-platform-lock.mjs",
];

/** Lockfiles that name the shell packages. They change for every dependency, so only the shell entries count. */
export const BUNDLED_SHELL_LOCKFILES = ["package-lock.json", "bun.lock", "packages/coding-agent/install-lock/package-lock.json"];

/** A lockfile line whose key names a shell package, with the deeper-indented lines of its entry. */
const SHELL_LOCK_ENTRY = /^([ \t]*)"[^"\n]*senpi-shell-win32-[^"\n]*":.*(?:\n\1[ \t]+.*)*/gm;

/** The shell packages' entries in a committed lockfile, or undefined when it cannot be read or holds none. */
function shellLockEntries(revision, path) {
	const { status, stdout } = spawnSync("git", ["show", `${revision}:${path}`], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "inherit"],
	});
	return status === 0 ? stdout.match(SHELL_LOCK_ENTRY)?.join("\n") : undefined;
}

/**
 * @param {readonly string[]} paths  repo-relative paths a pull request changes
 * @param {string} [base]  revision HEAD is compared with; without one, every lockfile change counts
 * @returns {boolean}  whether the pull request must prove the bundled Windows shell
 */
function touchesBundledShell(paths, base) {
	return paths.some((path) => {
		if (BUNDLED_SHELL_LOCKFILES.includes(path)) {
			const before = base && shellLockEntries(base, path);
			return !before || before !== shellLockEntries("HEAD", path);
		}
		return BUNDLED_SHELL_PATHS.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry));
	});
}

function main(argv) {
	const { positionals: [command], values: { base } } = parseArgs({ args: argv, allowPositionals: true, options: { base: { type: "string" } } });
	if (command !== "select") throw new Error(`unknown command: ${command}`);
	// Git's -z format preserves tabs, newlines and non-ASCII paths. Keep newline input for the standalone CLI.
	const input = readFileSync(0, "utf8");
	const paths = input.split(input.includes("\0") ? "\0" : "\n").filter(Boolean);
	const fullCi = needsFullCi(paths);
	const cases = selectEqCases(paths);
	const reaching = paths.find((path) => eqSkipReason(path) === null);
	console.log(`EQ cases: ${cases === "" ? "none" : `${cases} (first path that reaches EQ: ${reaching})`} (${paths.length} changed paths)`);
	const codingAgent = touchesCodingAgent(paths);
	const bundledShell = touchesBundledShell(paths, base);
	console.log(`diff scope: full_ci=${fullCi} coding_agent=${codingAgent} bundled_shell=${bundledShell}`);
	if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `cases=${cases}\ncoding_agent=${codingAgent}\nbundled_shell=${bundledShell}\nfull_ci=${fullCi}\n`);
	return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	process.exitCode = main(process.argv.slice(2));
}
