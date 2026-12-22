import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { tempDir, writeFakeCommand } from "./shell-package.test-support.mjs";
import { evaluateExpression, isTruthy } from "./workflow-text.test-support.mjs";

// The shell-release job of publish-npm.yml (senpi#9103): these tests run the steps' own scripts.
const { steps } = parse(readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8")).jobs["shell-release"];
const step = (name) => steps.find((candidate) => candidate.name === name);

test("admits, downloads and packs before it publishes, and a dry run stops there", () => {
	const names = steps.map(({ name }) => name);
	const order = ["Admit the shell publication", "Download the tested artifacts", "Pack both arches", "Publish both arches", "Read both arches back with their provenance"];
	assert.deepEqual(names.filter((name) => order.includes(name)), order);
	const live = (name, dry_run) => step(name).if === undefined || isTruthy(evaluateExpression(step(name).if, { inputs: { dry_run } }));
	assert.deepEqual(order.filter((name) => live(name, true)), order.slice(0, 3));
	assert.deepEqual(order.filter((name) => live(name, false)), order);
});

/** Run a step's own script with a fake npm that drains stdin, logs its arguments and fails for `failOn`. */
function runStep(t, name, { failOn = "none", served = {} } = {}) {
	const dir = tempDir(t);
	const packed = ["x64", "arm64"].map((arch) => ({ name: `shell-${arch}`, version: "1.2.3", tarball: join(dir, `${arch}.tgz`), integrity: `sha512-${arch}` }));
	writeFileSync(join(dir, "shell-packages.jsonl"), packed.map((row) => `${JSON.stringify(row)}\n`).join(""));
	const log = `const { appendFileSync, readFileSync } = require("node:fs"); readFileSync(0); const args = process.argv.slice(2); appendFileSync(process.env.LOG, args.join(" ") + "\\n");`;
	writeFakeCommand(join(dir, "bin"), "npm", `${log} if (args[1].includes("${failOn}")) process.exit(1);
const view = (arch) => ({ "dist.integrity": "sha512-" + arch, "dist.attestations": { provenance: {} }, ...${JSON.stringify(served)} });
if (args[0] === "view") console.log(JSON.stringify(view(args[1].includes("arm64") ? "arm64" : "x64")));`);
	writeFakeCommand(join(dir, "bin"), "node", log);
	writeFileSync(join(dir, "log"), "");
	const { status, stderr } = spawnSync("bash", ["-c", step(name).run], {
		encoding: "utf8",
		input: "",
		env: { PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`, RUNNER_TEMP: dir, LOG: join(dir, "log"), GITHUB_SHA: "f".repeat(40) },
	});
	return { status, stderr, calls: readFileSync(join(dir, "log"), "utf8").replaceAll(`${dir}/`, "").trim().split("\n") };
}

test("publishes both tarballs with provenance and stops at the first failure", (t) => {
	const flags = "--provenance --access public --tag latest --ignore-scripts";
	assert.deepEqual(runStep(t, "Publish both arches"), { status: 0, stderr: "", calls: [`publish x64.tgz ${flags}`, `publish arm64.tgz ${flags}`] });
	const failed = runStep(t, "Publish both arches", { failOn: "x64.tgz" });
	assert.deepEqual([failed.status, failed.calls], [1, [`publish x64.tgz ${flags}`]]);
});

test("reads back the dispatched commit's provenance and the packed integrity of both arches", (t) => {
	const readback = "Read both arches back with their provenance";
	const good = runStep(t, readback);
	assert.equal(good.status, 0, good.stderr);
	assert.deepEqual(good.calls.map((call) => call.split(" ").slice(0, 2).join(" ")), ["scripts/verify-npm-publish.mjs --packages", "view shell-x64@1.2.3", "view shell-arm64@1.2.3"]);
	assert.equal(good.calls[0], `scripts/verify-npm-publish.mjs --packages shell-x64,shell-arm64 --version 1.2.3 --git-commit ${"f".repeat(40)}`);
	for (const served of [{ "dist.integrity": "sha512-other" }, { "dist.attestations": null }]) {
		const bad = runStep(t, readback, { served });
		assert.equal(bad.status, 1);
		assert.match(bad.stderr, /npm does not serve the packed bytes of shell-x64@1\.2\.3 with provenance/);
	}
});
