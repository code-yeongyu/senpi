import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { tempDir, writeFakeCommand } from "./shell-package.test-support.mjs";
import { SHELL_TARGETS } from "./shell-pin.mjs";
import { evaluateExpression, isTruthy } from "./workflow-text.test-support.mjs";

// The shell jobs of publish-npm.yml (senpi#9103). The guard reads an earlier attempt from the record step and from
// the publish steps' names and results, so their order and names are a contract.
const { "shell-pack": pack, "shell-release": release, "shell-verify": verify, "shell-wait": wait } = parse(readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8")).jobs;
const step = (name) => [...pack.steps, ...release.steps].find((candidate) => candidate.name === name);
const LIVE = ["Record the version about to be published", ...SHELL_TARGETS.map((target) => `Publish ${target}`)];

test("admits, downloads, packs and records before it publishes each arch, and a dry run stops after the pack", () => {
	const order = ["Admit the shell publication", "Download the tested artifacts", "Pack both arches", ...LIVE];
	assert.deepEqual([...pack.steps, ...release.steps].map(({ name }) => name).filter(name => order.includes(name)), order);
	assert.equal(release.needs, "shell-pack");
	assert.deepEqual(pack.permissions, { actions: "read", contents: "read" });
	assert.ok(release.steps.findIndex(({ name }) => name === "Verify both shell packages before either upload") < release.steps.indexOf(step(LIVE[0])));
	assert.equal(release.steps.at(-2).name, LIVE[1]);
	assert.equal(release.steps.at(-1).name, LIVE[2]);
	const runs = (name, dry_run) => step(name).if === undefined || isTruthy(evaluateExpression(step(name).if, { inputs: { dry_run } }));
	assert.deepEqual(order.filter((name) => runs(name, true)), order.slice(0, 3));
	assert.deepEqual(order.filter((name) => runs(name, false)), order);
	assert.equal(release.name, "Bundled shell release");
	assert.equal(step(LIVE[0]).with.name, "senpi-shell-packed-${{ needs.shell-pack.outputs.version }}");
});

test("each publish step publishes its own arch's tarball with provenance and fails when npm refuses it", (t) => {
	const dir = tempDir(t);
	const rows = SHELL_TARGETS.map((arch) => JSON.stringify({ arch, tarball: `/packed/${arch}.tgz` }));
	writeFileSync(join(dir, "shell-packages.jsonl"), `${rows.join("\n")}\n`);
	writeFakeCommand(join(dir, "bin"), "npm", 'console.log(process.argv.slice(2).join(" ")); process.exit(Number(process.env.NPM_EXIT));');
	const publish = (target, exit) =>
		spawnSync("bash", ["-e", "-c", step(`Publish ${target}`).run], {
			encoding: "utf8",
			env: { PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`, RUNNER_TEMP: dir, NPM_EXIT: exit },
		});
	for (const target of SHELL_TARGETS) {
		const accepted = publish(target, "0");
		assert.equal(accepted.status, 0, accepted.stderr);
		assert.equal(accepted.stdout, `publish /packed/${target}.tgz --provenance --access public --tag latest --ignore-scripts\n`);
		assert.equal(publish(target, "1").status, 1);
	}
});

test("the availability job can only wait: no OIDC, no publish, and more time than the script's deadline", () => {
	assert.deepEqual(verify.permissions, { contents: "read" });
	assert.ok(verify.steps.every(({ run = "" }) => !/npm publish/.test(run)));
	assert.ok(wait["timeout-minutes"] > 45);
	assert.deepEqual(wait.permissions, { contents: "read" });
	assert.ok(wait.steps.every(({ run = "" }) => !/npm publish/.test(run)));
	assert.deepEqual(verify.needs, ["shell-release", "shell-wait"]);
	assert.equal(verify["runs-on"], "ubuntu-latest");
	// The three-minute comparison plus set-up; the long wait belongs to shell-wait.
	assert.equal(verify["timeout-minutes"], 10);
	assert.equal(verify.steps.at(-1).env.NPM_PUBLISH_READBACK_DEADLINE_MS, "180000");
	assert.equal(verify.steps.at(-1).env.NPM_PUBLISH_INTEGRITIES, "${{ needs.shell-release.outputs.integrities }}");
	assert.match(verify.steps.at(-1).run, /--require-integrity --shell/);
	assert.equal(step("Recheck previous shell attempts").if, undefined);
});

test("the shell upload rejects a changed digest, record or second tarball before the first publish (senpi#10065)", (t) => {
	const dir = tempDir(t);
	const packed = join(dir, "shell-packages");
	mkdirSync(packed);
	mkdirSync(join(packed, "package"));
	const rows = SHELL_TARGETS.map((arch) => {
		const name = `@code-yeongyu/senpi-shell-${arch}`;
		writeFileSync(join(packed, "package/package.json"), JSON.stringify({ name, version: "1.2.3" }));
		execFileSync("tar", ["-czf", `${arch}.tgz`, "package/package.json"], { cwd: packed });
		const integrity = "sha512-" + createHash("sha512").update(readFileSync(join(packed, `${arch}.tgz`))).digest("base64");
		return JSON.stringify({ arch, name, integrity, tarball: `/build/${arch}.tgz`, version: "1.2.3" });
	});
	writeFileSync(join(dir, "shell-packages.jsonl"), rows.join("\n"));
	const env = { PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, "outputs"), EXPECTED_VERSION: "1.2.3" };
	const prepare = step("Pack both arches").run.replace(/^node scripts\/shell-pack\.mjs .*$/m, "");
	const result = spawnSync("bash", ["-e", "-c", prepare], { env, encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	const digest = createHash("sha256").update(readFileSync(join(packed, "SHA256SUMS"))).digest("hex");
	assert.match(readFileSync(env.GITHUB_OUTPUT, "utf8"), new RegExp(`manifest_sha256=${digest}`));
	const verify = (sha) => spawnSync("bash", ["-e", "-c", step("Verify both shell packages before either upload").run], {
		env: { ...env, MANIFEST_SHA256: sha }, encoding: "utf8",
	});
	const checked = verify(digest);
	assert.equal(checked.status, 0, checked.stderr);
	const output = readFileSync(env.GITHUB_OUTPUT, "utf8").match(/^integrities=(.+)$/m);
	assert.deepEqual(JSON.parse(output[1]), Object.fromEntries(rows.map(row => [JSON.parse(row).name, JSON.parse(row).integrity])));
	env.EXPECTED_VERSION = "1.2.4";
	assert.notEqual(verify(digest).status, 0);
	env.EXPECTED_VERSION = "1.2.3";
	assert.deepEqual(readFileSync(join(dir, "shell-packages.jsonl"), "utf8").trim().split("\n").map(row => JSON.parse(row).tarball),
		SHELL_TARGETS.map(arch => join(packed, `${arch}.tgz`)));
	assert.notEqual(verify("0".repeat(64)).status, 0);
	for (const name of ["shell-packages.jsonl", "win32-arm64.tgz"]) {
		const path = join(packed, name);
		const original = readFileSync(path);
		writeFileSync(path, "changed");
		assert.notEqual(verify(digest).status, 0);
		writeFileSync(path, original);
	}
});
