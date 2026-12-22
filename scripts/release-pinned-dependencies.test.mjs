import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseBunLock } from "./bun-lock-workspace-specifiers.mjs";
import { CHANGELOGS } from "./release-changelog.mjs";
import { FORCED_SUITE_PARTS, forcedSuiteResultFile } from "./release-forced-suite-results.mjs";
import { WORKSPACE_PACKAGES } from "./release-packages.mjs";

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const REPOSITORY = dirname(SCRIPTS);
const OLD = "2026.12.22-7";
const VERSION = "2026.12.22-8";
const json = (value) => `${JSON.stringify(value, null, "\t")}\n`;

// senpi#9462: release 2026.12.22-8 passed every test and then failed in "stamp" (run 51105951301). A dependency refresh
// had landed on main after the pin, in the manifests and lockfiles the release stamps. The real release.mjs runs here in
// a real repository: Git merges, npm and bun lock. Replaced are only npm's `run` (build, check) and `view` (registry), and
// the three scripts that need senpi's sources and full dependency tree. The dependency lives in the repository, so nothing is fetched.
it("a release stamps although main changed dependencies after the pin", { timeout: 180_000, skip: process.platform === "win32" }, () => {
	const root = mkdtempSync(join(tmpdir(), "senpi-release-deps-"));
	const work = join(root, "work");
	const bin = join(root, "bin");
	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(npm_|GITHUB_)/i.test(key))),
		PATH: `${bin}${delimiter}${process.env.PATH}`,
		HOME: root,
		GITHUB_OUTPUT: join(root, "outputs"),
		SENPI_DEFER_RELEASE_PUSH: "1",
		npm_config_offline: "true",
	};
	const run = (command, args) => execFileSync(command, args, { cwd: work, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	const git = (...args) => run("git", args);
	const write = (path, text) => {
		mkdirSync(dirname(join(work, path)), { recursive: true });
		writeFileSync(join(work, path), text);
	};
	const show = (ref, path) => JSON.parse(git("show", `${ref}:${path}`));
	const lockAll = () => {
		run("npm", ["install", "--package-lock-only", "--ignore-scripts"]);
		run("node", ["scripts/regenerate-bun-lock-isolated.mjs"]);
	};
	const commit = (message) => {
		git("add", "-A");
		git("commit", "-q", "-m", message);
		return git("rev-parse", "HEAD");
	};
	const manifests = (dependency) => {
		for (const path of WORKSPACE_PACKAGES) {
			const { name, private: hidden } = JSON.parse(readFileSync(join(REPOSITORY, path), "utf8"));
			// As in senpi, the version line and a dependency on a stamped workspace sit right beside the outside dependency.
			const uses = path === "packages/coding-agent/package.json" ? { dependencies: { "@earendil-works/pi-ai": OLD, "@earendil-works/pi-dep": dependency } } : {};
			write(path, json({ name, ...(hidden ? { private: true } : {}), version: OLD, ...uses }));
		}
	};
	try {
		mkdirSync(work);
		mkdirSync(bin);
		for (const [name, body] of [
			["npm", `case "$1" in run) exit 0;; view) echo "\\"$2\\""; exit 0;; esac; exec "${execFileSync("which", ["npm"], { encoding: "utf8" }).trim()}" "$@"`],
			["node", `case "$1" in scripts/generate-coding-agent-install-lock.mjs|scripts/check-claude-code-model-support.mjs) exit 0;; esac; exec "${process.execPath}" "$@"`],
		]) {
			writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
			chmodSync(join(bin, name), 0o755);
		}
		git("init", "-q", "-b", "main");
		for (const [key, value] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"], ["tag.gpgsign", "false"]]) git("config", key, value);
		cpSync(SCRIPTS, join(work, "scripts"), { recursive: true, filter: (path) => !/node_modules|\.test\.m?[jt]s$|\/qa(\/|$)/.test(path) });
		cpSync(join(REPOSITORY, "packages/pty/runtime"), join(work, "packages/pty/runtime"), { recursive: true });
		// It loads senpi's own update checker, which is not part of this repository.
		write("scripts/release-version-guard.mjs", "");
		write(".gitignore", "node_modules\n");
		write("package.json", json({ name: "fixture", private: true, workspaces: ["packages/*", "vendor/*"] }));
		write("vendor/pi-dep/package.json", json({ name: "@earendil-works/pi-dep", private: true, version: "1.0.0" }));
		for (const path of CHANGELOGS) write(path, "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- Fixture.\n");
		manifests("1.0.0");
		lockAll();
		const pinned = commit("pinned");
		git("init", "-q", "--bare", "-b", "main", join(root, "origin.git"));
		git("remote", "add", "origin", join(root, "origin.git"));
		manifests("1.1.0");
		write("vendor/pi-dep/package.json", json({ name: "@earendil-works/pi-dep", private: true, version: "1.1.0" }));
		lockAll();
		const refresh = commit("refresh dependencies");
		git("push", "-q", "origin", "main");
		git("checkout", "-q", "-B", "main", pinned);
		const results = join(root, "results");
		mkdirSync(results);
		for (const { id, part, shard, of } of FORCED_SUITE_PARTS)
			writeFileSync(join(results, forcedSuiteResultFile(id)), JSON.stringify({ part, shard, of, tested_sha: pinned, exit: 0, files: 1, tests: 1 }));

		const release = spawnSync("node", ["scripts/release.mjs", "--version", VERSION, "--sha", pinned, "--shard-results", results], { cwd: work, env, encoding: "utf8" });

		assert.equal(release.status, 0, `${release.stdout.slice(-1500)}\n${release.stderr.slice(-1500)}`);
		const manifest = "packages/coding-agent/package.json";
		// main keeps its new dependency and gets the version, in the manifest and in both lockfiles.
		assert.deepEqual(show("HEAD", manifest).dependencies, { "@earendil-works/pi-ai": VERSION, "@earendil-works/pi-dep": "1.1.0" });
		for (const path of WORKSPACE_PACKAGES) {
			assert.equal(show("HEAD", path).version, VERSION, path);
			assert.equal(show("HEAD", "package-lock.json").packages[dirname(path)].version, VERSION, path);
		}
		const npmLock = show("HEAD", "package-lock.json").packages;
		const bunLock = parseBunLock(git("show", "HEAD:bun.lock")).workspaces;
		for (const locked of [npmLock, bunLock]) assert.deepEqual(locked[dirname(manifest)].dependencies, show("HEAD", manifest).dependencies);
		assert.equal(npmLock["vendor/pi-dep"].version, "1.1.0");
		// Both package managers agree that nothing is left to update.
		run("npm", ["ci", "--dry-run", "--ignore-scripts"]);
		run("node", ["scripts/regenerate-bun-lock-isolated.mjs", "--check"]);
		assert.equal(git("status", "--porcelain"), "");
		// The tag is the pinned commit and its version, without the later dependency.
		assert.equal(git("rev-parse", `v${VERSION}^`), pinned);
		assert.equal(show(`v${VERSION}`, manifest).dependencies["@earendil-works/pi-dep"], "1.0.0");
		assert.equal(git("merge-base", "--is-ancestor", refresh, "HEAD"), "");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
