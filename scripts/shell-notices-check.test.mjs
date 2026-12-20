import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dep = (pkg, ...kinds) => ({ pkg, dep_kinds: kinds.map(kind => ({ kind })) });
const nodes = [
	{ id: "omp-shell", deps: [dep("runtime", null), dep("tests", "dev")] },
	{ id: "runtime", deps: [dep("generator", "dev", "build")] },
	{ id: "generator", deps: [dep("shared", null)] },
	{ id: "shared", deps: [] },
	{ id: "tests", deps: [] },
];
const packages = nodes.map(({ id }) => ({ id, name: id, version: "1.0.0" }));
const credits = ["omp-shell", "runtime", "generator", "shared"];

function check(t, names, graph = nodes) {
	const dir = mkdtempSync(join(tmpdir(), "shell notices "));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "metadata.json"), JSON.stringify({ packages, resolve: { nodes: graph } }));
	writeFileSync(join(dir, "notices.txt"), names.map(name => `Crate: ${name} 1.0.0\r\n`).join(""));
	return spawnSync(process.execPath, [join(import.meta.dirname, "shell-notices-check.mjs"),
		"--metadata", "metadata.json", "--notices", "notices.txt"], { cwd: dir, encoding: "utf8" });
}

test("accepts normal and transitive build credits without dev-only crates", t => {
	const result = check(t, credits);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /crates=4 missing=0/);
});

test("reports a missing build dependency even when a similarly named crate is credited", t => {
	const result = check(t, [...credits.filter(name => name !== "generator"), "generator-extra"]);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /generator 1\.0\.0/);
});

test("lists all missing dependencies together", t => {
	const result = check(t, ["omp-shell", "generator"]);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /runtime 1\.0\.0, shared 1\.0\.0/);
});

test("rejects a truncated resolve graph instead of dropping dependencies", t => {
	const result = check(t, credits, nodes.filter(node => node.id !== "runtime"));
	assert.equal(result.status, 1);
	assert.match(result.stderr, /metadata for runtime/);
});
