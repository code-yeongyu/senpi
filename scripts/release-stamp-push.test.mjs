import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { evaluateExpression, isTruthy, runnerFor } from "./workflow-text.test-support.mjs";

const source = readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8");
const { stamp, release, pack, "push-release": pusher } = parse(source).jobs;
const step = (job, name) => job.steps.find((candidate) => candidate.name === name);
const prepare = step(stamp, "Run release");
const bundle = step(stamp, "Bundle release refs");
const upload = step(stamp, "Upload release refs");
const fetch = step(pusher, "Fetch release refs from the bundle");
const guard = step(pusher, "Verify the release commit");
const push = step(pusher, "Push release refs");
const publish = step(release, "Publish prepared version");
const main = "refs/heads/main";
const marker = "test-only-push-marker";

// senpi#6645: even a dispatch naming a main SHA must not write from another ref. senpi#7894: the token lives only in
// the GitHub-hosted push-release job, which pushes the refs the hosted stamp job bundled after its checks.
test("only a live stamp on main receives the push token, and only after the checks", () => {
	assert.ok(stamp.steps.indexOf(bundle) > stamp.steps.indexOf(prepare));
	// A dry run packs only after release.mjs checked the working tree: packing rewrites build output, and an earlier
	// pack turned the dry run's "working tree clean" into a dirty-tree warning (senpi#8668).
	assert.ok(stamp.steps.indexOf(step(stamp, "Pack and verify the npm tarballs (dry run)")) > stamp.steps.indexOf(prepare));
	assert.ok(stamp.steps.indexOf(upload) > stamp.steps.indexOf(bundle));
	assert.equal(prepare.env.GH_TOKEN, "${{ github.token }}");
	assert.equal(prepare.env.SENPI_DEFER_RELEASE_PUSH, "1");
	assert.equal(bundle.env.BRANCH, `\${{ steps.${prepare.id}.outputs.branch }}`);
	assert.equal(bundle.env.TAG, `\${{ steps.${prepare.id}.outputs.tag }}`);
	for (const field of ["branch", "tag", "commit", "tag_commit"]) {
		assert.equal(stamp.outputs[field], `\${{ steps.${bundle.id}.outputs.${field} }}`);
	}
	assert.equal(stamp.outputs.bundle_sha256, `\${{ steps.${bundle.id}.outputs.sha256 }}`);
	assert.deepEqual(pusher.needs, ["preflight", "stamp", "push-credential"]);
	// stamp waits on the forced-suite jobs, which a run without force_tests skips; without always() the implicit
	// success() skipped the push with them and the release ended green with no tag (2026.12.15-2).
	assert.match(pusher.if, /^\$\{\{ (?:inputs\.ask-publishing-right != true && )?always\(\) && /);
	assert.match(stamp.if, /^\$\{\{ (?:inputs\.ask-publishing-right != true && )?always\(\) && /);
	// Every prerequisite falls back to GitHub when no pool was selected.
	const { jobs } = parse(source);
	for (const need of stamp.needs) {
		assert.equal(runnerFor(jobs[need], {}), "ubuntu-latest", `stamp waits on ${need}`);
	}
	assert.equal(pusher["runs-on"], "ubuntu-latest");
	assert.deepEqual(pusher.permissions, { contents: "read" });
	assert.equal(step(pusher, "Checkout").with["persist-credentials"], false);
	assert.ok(pusher.steps.indexOf(fetch) < pusher.steps.indexOf(guard));
	assert.ok(pusher.steps.indexOf(guard) < pusher.steps.indexOf(push));
	assert.equal(guard.env.BASE_SHA, "${{ needs.preflight.outputs.base_sha }}");
	assert.equal(guard.env.PINNED_SHA, "${{ inputs.sha }}");
	assert.equal(guard.env.HOTFIX_BASE, "${{ needs.preflight.outputs.hotfix_base }}");
	assert.equal(guard.env.HOTFIX_PARENT, "${{ needs.stamp.outputs.hotfix_parent }}");
	assert.equal(stamp.outputs.hotfix_parent, "${{ steps.stamp.outputs.hotfix_parent }}");
	assert.equal(guard.env.TAG_COMMIT, fetch.env.TAG_COMMIT);
	assert.equal(guard.env.COMMIT, fetch.env.COMMIT);
	assert.equal(push.if, undefined, "the push runs whenever its job does");
	assert.equal(push.env.BRANCH, "${{ needs.stamp.outputs.branch }}");
	assert.equal(push.env.TAG, "${{ needs.stamp.outputs.tag }}");
	assert.equal(fetch.env.BUNDLE_SHA256, "${{ needs.stamp.outputs.bundle_sha256 }}");
	assert.equal((source.match(/secrets\.UPSTREAM_AUTOMATION_TOKEN(?! != '')/g) ?? []).length, 1);
	const refusalName = (job) => (job === stamp ? "Refuse a live release from any ref but main" : "Refuse a live publish from any ref but its release tag");
	for (const job of [stamp, pack, release]) {
		const refusal = step(job, refusalName(job));
		assert.ok(job.steps.indexOf(refusal) < job.steps.indexOf(step(job, "Checkout")));
		assert.match(refusal.run, /exit 1/);
		assert.equal(step(job, "Checkout").with["persist-credentials"], false);
	}
	for (const ref of [main, "refs/heads/topic", "refs/tags/v2026.11.13"]) {
		for (const dryRun of [false, true]) {
			for (const publishOnly of [false, true]) {
				for (const sha of ["", "a".repeat(40)]) {
					const context = {
						github: { ref },
						inputs: { dry_run: dryRun, "publish-only": publishOnly, sha, force_tests: true, version: "2026.11.13" },
						secrets: { UPSTREAM_AUTOMATION_TOKEN: marker },
					};
					const runs = (candidate) => isTruthy(evaluateExpression(candidate.if, context));
					const credential = parse(source).jobs["push-credential"];
					const checksToken = isTruthy(evaluateExpression(credential.if.slice(3, -2), context));
					const needs = {
						preflight: { result: "success" },
						stamp: { result: "success" },
						"push-credential": { result: checksToken ? "success" : "skipped" },
					};
					const pushes = isTruthy(evaluateExpression(pusher.if.slice(3, -2), { ...context, needs }));
					assert.equal(checksToken, !publishOnly && !dryRun && ref === main);
					for (const need of ["preflight", "stamp", "push-credential"]) {
						for (const result of ["failure", "cancelled", "skipped"]) {
							const failed = { ...context, needs: { ...needs, [need]: { result } } };
							assert.equal(isTruthy(evaluateExpression(pusher.if.slice(3, -2), failed)), false, `${need} ${result}`);
						}
					}
					const job = publishOnly ? release : stamp;
					// senpi#9326: a publish-only run publishes live only from its release tag, so npm provenance attests the
					// tag commit; a publish-only dry run may also run on main. The stamp still runs live only from main.
					const releaseTag = "refs/tags/v2026.11.13";
					const refused = publishOnly ? ref !== releaseTag && (!dryRun || ref !== main) : ref !== main && !dryRun;
					assert.equal(runs(step(job, refusalName(job))), refused);
					assert.equal(runs(prepare), !publishOnly && (ref === main || dryRun));
					assert.equal(runs(publish), publishOnly && (ref === releaseTag || dryRun));
					assert.equal(runs(bundle), !publishOnly && !dryRun && ref === main);
					assert.equal(pushes, !publishOnly && !dryRun && ref === main);
					if (!publishOnly) {
						const token = evaluateExpression(push.env.GH_TOKEN.slice(3, -2), context);
						assert.equal(token, pushes ? marker : "");
					}
				}
			}
		}
	}
});

test("the stamp VM uses no dependency caches and uploads only the release refs bundle", () => {
	assert.equal(step(stamp, "Setup Bun").with["no-cache"], true);
	assert.equal(step(stamp, "Setup Node.js").with["package-manager-cache"], false);
	for (const candidate of stamp.steps) {
		if (candidate === upload) continue;
		assert.doesNotMatch(candidate.uses ?? "", /^(?:actions\/(?:upload-artifact|cache)|Swatinem\/rust-cache)(?:@|\/)/i);
	}
	assert.match(upload.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/);
	assert.equal(upload.with.path, "${{ runner.temp }}/release-refs/release.bundle");
	assert.equal(upload.with["retention-days"], 1);
});

// The real hand-off: the stamp step's script bundles the refs on one clone, the push job's scripts fetch the bundle
// into a fresh clone, check its sha256 and commits, and push branch and tag to the remote.
for (const hotfix of [false, true]) {
	test(`the push job alone sends the ${hotfix ? "hotfix" : "main"} branch and release tag from the stamp bundle, without logging the token`, (t) => {
		const root = mkdtempSync(join(tmpdir(), "stamp-push-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		const identity = ["-c", "user.name=t", "-c", "user.email=t@e", "-c", "commit.gpgsign=false"];
		const version = "2026.12.13";
		const tag = `v${version}`;
		const branch = hotfix ? `hotfix/${tag}` : "main";
		const remote = join(root, "remote.git");
		git(root, "init", "-q", "--bare", "-b", "main", remote);
		const seed = join(root, "seed");
		git(root, "init", "-q", "-b", "main", seed);
		writeFileSync(join(seed, "package-lock.json"), "base");
		git(seed, "add", "package-lock.json");
		git(seed, ...identity, "commit", "-qm", "base");
		const base = git(seed, "rev-parse", "HEAD");
		git(seed, "push", "-q", remote, "main");
		const stamped = join(root, "stamped");
		git(root, "clone", "-q", remote, stamped);
		if (hotfix) {
			git(stamped, "checkout", "-q", "-b", branch);
			git(stamped, ...identity, "commit", "-qm", "hotfix pick", "--allow-empty");
		}
		const parent = git(stamped, "rev-parse", "HEAD");
		writeFileSync(join(stamped, "package-lock.json"), "stamp");
		git(stamped, ...identity, "commit", "-qam", "stamp");
		git(stamped, "tag", tag);
		const remoteRefs = () => git(root, "ls-remote", "--refs", remote).split("\n").map((row) => row.split("\t")[1]);
		assert.deepEqual(remoteRefs(), ["refs/heads/main"]);

		const stampOutput = join(root, "stamp-outputs");
		const commands = new URL("./release-commands.mjs", import.meta.url);
		execFileSync(process.execPath, ["--input-type=module", "-e",
			`import { gitPush } from "${commands.href}"; gitPush("${branch}", false); gitPush("${tag}", false);`], {
			cwd: stamped,
			env: { PATH: process.env.PATH, GITHUB_OUTPUT: stampOutput, SENPI_DEFER_RELEASE_PUSH: prepare.env.SENPI_DEFER_RELEASE_PUSH },
		});
		assert.deepEqual(remoteRefs(), ["refs/heads/main"], "the deferred push sent nothing");
		const readOutputs = (file) => Object.fromEntries(readFileSync(file, "utf8").trim().split("\n").map((line) => line.split("=")));
		const prepared = readOutputs(stampOutput);
		const runnerTemp = join(root, "runner-temp");
		const bundleOutput = join(root, "bundle-outputs");
		const env = { PATH: process.env.PATH, RUNNER_TEMP: runnerTemp, VERSION: version, HOTFIX: String(hotfix) };
		const bundled = spawnSync("bash", ["-e", "-c", bundle.run], {
			cwd: stamped, encoding: "utf8",
			env: { ...env, GITHUB_OUTPUT: bundleOutput, BRANCH: prepared.branch, TAG: prepared.tag },
		});
		assert.equal(bundled.status, 0, bundled.stderr);
		const outputs = readOutputs(bundleOutput);
		assert.deepEqual([outputs.branch, outputs.tag], [branch, tag]);
		assert.equal(outputs.commit, git(stamped, "rev-parse", `refs/heads/${branch}`));

		const pushing = join(root, "pushing");
		git(root, "clone", "-q", remote, pushing);
		const summary = join(root, "summary");
		const fetchEnv = {
			...env, GITHUB_STEP_SUMMARY: summary, BRANCH: outputs.branch, TAG: outputs.tag,
			COMMIT: outputs.commit, TAG_COMMIT: outputs.tag_commit, BUNDLE_SHA256: outputs.sha256,
		};
		const fetched = (overrides) => spawnSync("bash", ["-e", "-c", fetch.run], { cwd: pushing, encoding: "utf8", env: { ...fetchEnv, ...overrides } });
		for (const overrides of [{ BUNDLE_SHA256: "0".repeat(64) }, { COMMIT: "0".repeat(40) }, { TAG_COMMIT: "0".repeat(40) }]) {
			assert.notEqual(fetched(overrides).status, 0, `the fetch accepted ${Object.keys(overrides)[0]}`);
		}
		const fetchResult = fetched({});
		assert.equal(fetchResult.status, 0, fetchResult.stderr);

		// senpi#10065: check the fetched release on the push side before any credential is used.
		if (hotfix) git(pushing, "tag", "v2026.12.12", base);
		const verify = (overrides = {}) => spawnSync("bash", ["-e", "-c", guard.run.replace("scripts/release-stamp-guard.mjs", new URL("./release-stamp-guard.mjs", import.meta.url).pathname)], {
			cwd: pushing, encoding: "utf8",
			env: { ...fetchEnv, BASE_SHA: base, HOTFIX_BASE: hotfix ? "v2026.12.12" : "", HOTFIX_PARENT: hotfix ? parent : "", ...overrides },
		});
		const good = verify();
		assert.equal(good.status, 0, good.stderr);
		assert.match(verify(hotfix ? { HOTFIX_PARENT: base } : { BASE_SHA: outputs.commit }).stderr, /parent/);
		if (!hotfix) {
			assert.equal(verify({ PINNED_SHA: parent }).status, 0);
			assert.notEqual(verify({ PINNED_SHA: outputs.commit }).status, 0);
		}
		git(pushing, "checkout", "-q", "--detach", parent);
		writeFileSync(join(pushing, "app.js"), "other");
		git(pushing, "add", "app.js");
		git(pushing, ...identity, "commit", "-qm", "unexpected file");
		const unexpected = git(pushing, "rev-parse", "HEAD");
		assert.match(verify({ COMMIT: unexpected, TAG_COMMIT: unexpected }).stderr, /app\.js/);

		const run = (overrides) => spawnSync("bash", ["-ex", "-c", push.run], {
			cwd: pushing,
			encoding: "utf8",
			env: { ...env, GH_TOKEN: marker, PINNED_SHA: "", BRANCH: outputs.branch, TAG: outputs.tag, GIT_TRACE: "1", ...overrides },
		});
		for (const overrides of [{ GH_TOKEN: "" }, { HOTFIX: String(!hotfix) }, { VERSION: "2026.12.14" }]) {
			assert.notEqual(run(overrides).status, 0);
			assert.deepEqual(remoteRefs(), ["refs/heads/main"]);
		}
		// The test remote is a local path, so the gh credential helper is never asked for the marker token.
		const result = run({});
		assert.equal(result.status, 0, result.stderr);
		assert.ok(!(result.stdout + result.stderr + git(pushing, "remote", "-v")).includes(marker));
		const expected = hotfix ? ["refs/heads/hotfix/v2026.12.13", "refs/heads/main", `refs/tags/${tag}`] : ["refs/heads/main", `refs/tags/${tag}`];
		assert.deepEqual(remoteRefs().sort(), expected.sort());
		assert.equal(git(root, "--git-dir", remote, "rev-parse", `refs/heads/${branch}`), outputs.commit);
		assert.equal(git(root, "--git-dir", remote, "rev-parse", `refs/tags/${tag}^{commit}`), outputs.tag_commit);
	});
}

// Run 52746509194: a pull request merged one minute after the dispatch stopped the release as "Unexpected release change".
test("a merge into main between the dispatch and the stamp is no foreign release change", () => {
	const root = mkdtempSync(join(tmpdir(), "release-moved-main-"));
	const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	const commit = (cwd, file, message) => {
		writeFileSync(join(cwd, file), message);
		git(cwd, "add", file);
		git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message);
		return git(cwd, "rev-parse", "HEAD");
	};
	try {
		const remote = join(root, "remote.git");
		const stamped = join(root, "stamped");
		const pushing = join(root, "pushing");
		git(root, "init", "-q", "--bare", "-b", "main", remote);
		git(root, "clone", "-q", remote, stamped);
		const base = commit(stamped, "package-lock.json", "base");
		git(stamped, "push", "-q", "origin", "HEAD:refs/heads/main");
		git(root, "clone", "-q", remote, pushing);
		commit(stamped, "app.js", "merged after the dispatch");
		git(stamped, "push", "-q", "origin", "HEAD:refs/heads/main");
		const moved = git(stamped, "rev-parse", "HEAD");
		git(stamped, "checkout", "-q", "--detach", base);
		const tagCommit = commit(stamped, "package-lock.json", "stamp");
		git(stamped, "-c", "user.name=Test", "-c", "user.email=test@example.com", "merge", "-q", "--no-edit", moved);
		const run = (tip) => {
			git(pushing, "fetch", "-q", stamped, tip);
			const script = guard.run.replace("scripts/release-stamp-guard.mjs", new URL("./release-stamp-guard.mjs", import.meta.url).pathname);
			return spawnSync("bash", ["-e", "-c", script], {
				cwd: pushing, encoding: "utf8",
				env: { PATH: process.env.PATH, BASE_SHA: base, PINNED_SHA: base, TAG_COMMIT: tagCommit, COMMIT: tip },
			});
		};
		const good = run(git(stamped, "rev-parse", "HEAD"));
		assert.equal(good.status, 0, good.stderr);
		const foreign = run(commit(stamped, "foreign.js", "never on main"));
		assert.notEqual(foreign.status, 0);
		assert.match(foreign.stderr, /Unexpected release change: A foreign\.js/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a release stops before any push when main cannot be fetched", () => {
	const root = mkdtempSync(join(tmpdir(), "release-no-main-"));
	const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	try {
		const remote = join(root, "remote.git");
		const pushing = join(root, "pushing");
		git(root, "init", "-q", "--bare", "-b", "main", remote);
		git(root, "clone", "-q", remote, pushing);
		const commit = (message) => {
			writeFileSync(join(pushing, "package-lock.json"), message);
			git(pushing, "add", "package-lock.json");
			git(pushing, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message);
			return git(pushing, "rev-parse", "HEAD");
		};
		const base = commit("base");
		git(pushing, "push", "-q", "origin", "HEAD:refs/heads/main");
		git(pushing, "fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main");
		const stamp = commit("stamp");
		const script = guard.run.replace("scripts/release-stamp-guard.mjs", new URL("./release-stamp-guard.mjs", import.meta.url).pathname);
		const run = () => spawnSync("bash", ["-e", "-c", script], {
			cwd: pushing, encoding: "utf8",
			env: { PATH: process.env.PATH, BASE_SHA: base, PINNED_SHA: base, TAG_COMMIT: stamp, COMMIT: stamp },
		});
		assert.equal(run().status, 0, "the same release passes while main can be fetched");
		const refs = () => git(root, "ls-remote", "--refs", remote);

		// The old copy of main is still there and would let the release pass; it must not be used.
		git(root, "--git-dir", remote, "update-ref", "-d", "refs/heads/main");
		const withoutMain = run();
		assert.notEqual(withoutMain.status, 0);
		assert.doesNotMatch(withoutMain.stdout, /Checked release/);
		assert.equal(refs(), "");
		git(pushing, "remote", "set-url", "origin", join(root, "gone.git"));
		assert.notEqual(run().status, 0);

		// A failed check ends the job: nothing after it runs in spite of a failure.
		assert.ok(pusher.steps.indexOf(guard) < pusher.steps.indexOf(push));
		assert.equal(guard["continue-on-error"], undefined);
		assert.equal(push.if, undefined);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
