import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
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

test("augments target-only crates before verification", t => {
	const result = check(t, ["omp-shell"], nodes, true);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /runtime 1\.0\.0/);
});


test("augments a Windows-only transitive crate before verification", t => {
	const dir = mkdtempSync(join(tmpdir(), "shell notices augment "));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const crateDir = join(dir, "addr2line-0.25.1");
	mkdirSync(crateDir);
	writeFileSync(join(crateDir, "LICENSE-MIT"), "MIT");
	const graph = [
		{ id: "omp-shell", deps: [dep("addr2line", null)] },
		{ id: "addr2line", deps: [] },
	];
	const targetPackages = [
		{ id: "omp-shell", name: "omp-shell", version: "1.0.0", manifest_path: join(dir, "Cargo.toml") },
		{ id: "addr2line", name: "addr2line", version: "0.25.1", manifest_path: join(crateDir, "Cargo.toml") },
	];
	writeFileSync(join(dir, "metadata.json"), JSON.stringify({ packages: targetPackages, resolve: { nodes: graph } }));
	writeFileSync(join(dir, "notices.txt"), "Crate: omp-shell 1.0.0\n");
	const before = spawnSync(process.execPath, [join(import.meta.dirname, "shell-notices-check.mjs"), "--metadata", "metadata.json", "--notices", "notices.txt"], { cwd: dir, encoding: "utf8" });
	assert.equal(before.status, 1);
	const augment = spawnSync(process.execPath, [join(import.meta.dirname, "shell-notices-augment.mjs"), "--metadata", "metadata.json", "--notices", "notices.txt"], { cwd: dir, encoding: "utf8" });
	assert.equal(augment.status, 0, augment.stderr);
	const after = spawnSync(process.execPath, [join(import.meta.dirname, "shell-notices-check.mjs"), "--metadata", "metadata.json", "--notices", "notices.txt"], { cwd: dir, encoding: "utf8" });
	assert.equal(after.status, 0, after.stderr);
});

test("rejects a truncated resolve graph instead of dropping dependencies", t => {
	const result = check(t, credits, nodes.filter(node => node.id !== "runtime"));
	assert.equal(result.status, 1);
	assert.match(result.stderr, /metadata for runtime/);
});
