import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parse } from "yaml";

// senpi#9326: release v2026.12.21-7 stamped a pinned commit, main moved before push-release, and the push was rejected
// non-fast-forward (an earlier run had pushed the tag without main). The push-release job's own scripts run here against
// a local remote whose main advances by one commit between the stamp and the push.
const { stamp, "push-release": pusher } = parse(readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8")).jobs;
const script = (job, name) => job.steps.find((candidate) => candidate.name === name).run;
const scriptsDir = fileURLToPath(new URL(".", import.meta.url));
const identity = ["-c", "user.name=t", "-c", "user.email=t@e", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];
const version = "2026.12.21";
const tag = `v${version}`;

function releaseWithAdvancedMain(t) {
	const root = mkdtempSync(join(tmpdir(), "push-resync-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	const commit = (cwd, file, message) => {
		writeFileSync(join(cwd, file), `${message}\n`);
		git(cwd, "add", file);
		git(cwd, ...identity, "commit", "-qm", message);
		return git(cwd, "rev-parse", "HEAD");
	};
	const remote = join(root, "remote.git");
	git(root, "init", "-q", "--bare", "-b", "main", remote);
	const seed = join(root, "seed");
	git(root, "clone", "-q", remote, seed);
	const pinned = commit(seed, "pinned.txt", "pinned");
	git(seed, "push", "-q", "origin", "HEAD:main");
	// The stamp job: the release commit on the pinned commit, its tag, and the next-cycle commit, bundled.
	const stamped = join(root, "stamped");
	git(root, "clone", "-q", remote, stamped);
	commit(stamped, "VERSION", `release: ${tag}`);
	git(stamped, ...identity, "tag", tag);
	commit(stamped, "NEXT", "Add [Unreleased] section for next cycle");
	const env = { PATH: process.env.PATH, HOME: root, RUNNER_TEMP: join(root, "runner-temp"), VERSION: version, HOTFIX: "false" };
	const bundleOutput = join(root, "bundle-outputs");
	const bundled = spawnSync("bash", ["-e", "-c", script(stamp, "Bundle release refs")], {
		cwd: stamped, encoding: "utf8", env: { ...env, GITHUB_OUTPUT: bundleOutput, BRANCH: "main", TAG: tag },
	});
	assert.equal(bundled.status, 0, bundled.stderr);
	const outputs = Object.fromEntries(readFileSync(bundleOutput, "utf8").trim().split("\n").map((line) => line.split("=")));
	// The push job checks out main, then main advances by one commit before it pushes.
	const pushing = join(root, "pushing");
	git(root, "clone", "-q", remote, pushing);
	symlinkSync(scriptsDir, join(pushing, "scripts"));
	const concurrent = commit(seed, "concurrent.txt", "merged after the stamp");
	git(seed, "push", "-q", "origin", "HEAD:main");
	const fetched = spawnSync("bash", ["-e", "-c", script(pusher, "Fetch release refs from the bundle")], {
		cwd: pushing,
		encoding: "utf8",
		env: { ...env, GITHUB_STEP_SUMMARY: join(root, "summary"), BRANCH: "main", TAG: tag, COMMIT: outputs.commit, TAG_COMMIT: outputs.tag_commit, BUNDLE_SHA256: outputs.sha256 },
	});
	assert.equal(fetched.status, 0, fetched.stderr);
	const pushRefs = (pinnedSha) => spawnSync("bash", ["-e", "-c", script(pusher, "Push release refs")], {
		cwd: pushing,
		encoding: "utf8",
		env: { ...env, GH_TOKEN: "test-only-token", BRANCH: "main", TAG: tag, PINNED_SHA: pinnedSha },
	});
	const remoteRef = (ref) => spawnSync("git", ["--git-dir", remote, "rev-parse", "--verify", "-q", ref], { encoding: "utf8" }).stdout.trim();
	const isAncestor = (ancestor, ref) => spawnSync("git", ["--git-dir", remote, "merge-base", "--is-ancestor", ancestor, ref]).status === 0;
	return { pinned, concurrent, outputs, pushRefs, remoteRef, isAncestor };
}

test("main advancing by one commit between stamp and push is merged in, and the tag still names the pinned release", (t) => {
	const { pinned, concurrent, outputs, pushRefs, remoteRef, isAncestor } = releaseWithAdvancedMain(t);
	const result = pushRefs(pinned);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.equal(remoteRef(`refs/tags/${tag}^{commit}`), outputs.tag_commit);
	assert.equal(remoteRef(`refs/tags/${tag}^`), pinned, "the release commit's parent is the pinned commit");
	assert.ok(isAncestor(concurrent, "refs/heads/main"), "main keeps the commit merged after the stamp");
	assert.ok(isAncestor(outputs.commit, "refs/heads/main"), "main carries the stamped release");
	assert.equal(isAncestor(concurrent, `refs/tags/${tag}`), false, "the tag never ships the later commit");
});

test("a rejected main push leaves no release tag on the remote: main and the tag go up atomically", (t) => {
	const { concurrent, pushRefs, remoteRef } = releaseWithAdvancedMain(t);
	// Without a pin there is nothing to resync onto, so main stays non-fast-forward and both pushes are refused.
	const result = pushRefs("");
	assert.notEqual(result.status, 0);
	assert.equal(remoteRef("refs/heads/main"), concurrent);
	assert.equal(remoteRef(`refs/tags/${tag}`), "", "a refused main push must not leave the tag behind");
});
