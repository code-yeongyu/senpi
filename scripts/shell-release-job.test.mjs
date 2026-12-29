import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { tempDir, writeFakeCommand } from "./shell-package.test-support.mjs";
import { SHELL_TARGETS } from "./shell-pin.mjs";
import { evaluateExpression, isTruthy } from "./workflow-text.test-support.mjs";

// The two shell jobs of publish-npm.yml (senpi#9103). The guard reads an earlier attempt from the record step and from
// the publish steps' names and results, so their order and names are a contract.
const { "shell-release": release, "shell-verify": verify } = parse(readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8")).jobs;
const step = (name) => release.steps.find((candidate) => candidate.name === name);
const LIVE = ["Record the version about to be published", ...SHELL_TARGETS.map((target) => `Publish ${target}`)];

test("admits, downloads, packs and records before it publishes each arch, and a dry run stops after the pack", () => {
	const order = ["Admit the shell publication", "Download the tested artifacts", "Pack every target", ...LIVE];
	assert.deepEqual(release.steps.slice(-order.length).map(({ name }) => name), order);
	const runs = (name, dry_run, targets = SHELL_TARGETS.join()) => step(name).if === undefined || isTruthy(evaluateExpression(step(name).if, { inputs: { dry_run }, steps: { pack: { outputs: { targets } } } }));
	assert.deepEqual(order.filter((name) => runs(name, true)), order.slice(0, 3));
	assert.deepEqual(order.filter((name) => runs(name, false)), order);
	assert.deepEqual(LIVE.slice(1).filter((name) => runs(name, false, "win32-x64,win32-arm64")), ["Publish win32-x64", "Publish win32-arm64"]);
	assert.equal(release.name, "Bundled shell release");
	assert.equal(step(LIVE[0]).with.name, "senpi-shell-packed-${{ steps.pack.outputs.version }}");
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
	assert.ok(verify["timeout-minutes"] > 45);
});
