import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { evaluateExpression, isTruthy } from "./workflow-text.test-support.mjs";

const source = readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8");
const { stamp, release } = parse(source).jobs;
const step = (job, name) => job.steps.find((candidate) => candidate.name === name);
const prepare = step(stamp, "Run release");
const push = step(stamp, "Push release refs");
const publish = step(release, "Publish prepared version");
const main = "refs/heads/main";
const marker = "test-only-push-marker";

// senpi#6645: even a dispatch naming a main SHA must not write from another ref.
test("only a live stamp on main receives the push token, and only after the checks", () => {
	assert.ok(stamp.steps.indexOf(push) > stamp.steps.indexOf(prepare));
	assert.equal(prepare.env.GH_TOKEN, "${{ github.token }}");
	assert.equal(prepare.env.SENPI_DEFER_RELEASE_PUSH, "1");
	assert.equal(push.env.BRANCH, `\${{ steps.${prepare.id}.outputs.branch }}`);
	assert.equal(push.env.TAG, `\${{ steps.${prepare.id}.outputs.tag }}`);
	assert.equal((source.match(/secrets\.UPSTREAM_AUTOMATION_TOKEN(?! != '')/g) ?? []).length, 1);
	for (const job of [stamp, release]) {
		const refusal = step(job, "Refuse a live release from any ref but main");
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
						inputs: { dry_run: dryRun, "publish-only": publishOnly, sha, force_tests: true },
						secrets: { UPSTREAM_AUTOMATION_TOKEN: marker },
					};
					const runs = (candidate) => isTruthy(evaluateExpression(candidate.if, context));
					const job = publishOnly ? release : stamp;
					const refused = ref !== main && (!dryRun || publishOnly);
					assert.equal(runs(step(job, "Refuse a live release from any ref but main")), refused);
					assert.equal(runs(prepare), !publishOnly && (ref === main || dryRun));
					assert.equal(runs(publish), publishOnly && (ref === main || dryRun));
					assert.equal(runs(push), !publishOnly && !dryRun && ref === main);
					if (!publishOnly) {
						const token = evaluateExpression(push.env.GH_TOKEN.slice(3, -2), context);
						assert.equal(token, runs(push) ? marker : "");
					}
				}
			}
		}
	}
});

test("the stamp VM uploads neither artifacts nor dependency caches", () => {
	assert.equal(step(stamp, "Setup Bun").with["no-cache"], true);
	assert.equal(step(stamp, "Setup Node.js").with["package-manager-cache"], false);
	assert.equal(step(stamp, "Cache Rust").with["save-if"], "false");
	for (const { uses } of stamp.steps) assert.doesNotMatch(uses ?? "", /^actions\/(upload-artifact|cache)(@|\/save@)/);
});

for (const hotfix of [false, true]) {
	test(`the push step alone sends the ${hotfix ? "hotfix" : "main"} branch and release tag, without logging the token`, (t) => {
		const root = mkdtempSync(join(tmpdir(), "stamp-push-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
		const version = "2026.12.13";
		const tag = `v${version}`;
		const branch = hotfix ? `hotfix/${tag}` : "main";
		git("init", "-q", "-b", branch);
		git("init", "-q", "--bare", "remote.git");
		git("remote", "add", "origin", "./remote.git");
		git("-c", "user.name=t", "-c", "user.email=t@e", "-c", "commit.gpgsign=false", "commit", "-qm", "stamp", "--allow-empty");
		git("tag", tag);
		const output = join(root, "outputs");
		const commands = new URL("./release-commands.mjs", import.meta.url);
		execFileSync(process.execPath, ["--input-type=module", "-e",
			`import { gitPush } from "${commands.href}"; gitPush("${branch}", false); gitPush("${tag}", false);`], {
			cwd: root,
			env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, SENPI_DEFER_RELEASE_PUSH: prepare.env.SENPI_DEFER_RELEASE_PUSH },
		});
		assert.equal(git("ls-remote", "origin"), "");
		const outputs = Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map((line) => line.split("=")));
		const run = (overrides) => spawnSync("bash", ["-ex", "-c", push.run], {
			cwd: root,
			encoding: "utf8",
			env: {
				PATH: process.env.PATH, GH_TOKEN: marker, BRANCH: outputs.branch, TAG: outputs.tag,
				VERSION: version, HOTFIX: String(hotfix), GIT_TRACE: "1", ...overrides,
			},
		});
		for (const overrides of [{ GH_TOKEN: "" }, { HOTFIX: String(!hotfix) }, { VERSION: "2026.12.14" }]) {
			assert.notEqual(run(overrides).status, 0);
			assert.equal(git("ls-remote", "origin"), "");
		}
		const result = run({});
		assert.equal(result.status, 0, result.stderr);
		assert.ok(!(result.stdout + result.stderr + git("remote", "-v")).includes(marker));
		const refs = git("ls-remote", "--refs", "origin").split("\n").map((row) => row.split("\t")[1]);
		assert.deepEqual(refs, [`refs/heads/${branch}`, `refs/tags/${tag}`]);
	});
}
