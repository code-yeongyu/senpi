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

function checkTree(t, treeText, creditsList) {
	const dir = mkdtempSync(join(tmpdir(), "shell notices tree "));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "tree.txt"), treeText);
	writeFileSync(join(dir, "notices.txt"), creditsList.map(credit => `Crate: ${credit}\r\n`).join(""));
	return spawnSync(process.execPath, [join(import.meta.dirname, "shell-notices-check.mjs"),
		"--tree", "tree.txt", "--notices", "notices.txt"], { cwd: dir, encoding: "utf8" });
}

test("accepts cargo tree output with Windows paths, proc-macros, dedupe markers, CRLF, and BOM", t => {
	// Regression for run 50990961628 / PR #9280: package-scoped cargo tree matches omp-shell builds.
	const tree = [
		"\uFEFFomp-shell v19.8.6 (D:\\a\\senpi\\senpi\\upstream\\crates\\shell)",
		"async-trait v0.1.92 (proc-macro)",
		"proc-macro2 v1.0.107 (*)",
		"windows-sys v0.61.2",
		"[build-dependencies]",
		"cc v1.12.0",
		"proc-macro2 v1.0.107 (*)",
	].join("\r\n") + "\r\n";
	const result = checkTree(t, tree, [
		"omp-shell 19.8.6",
		"async-trait 0.1.92",
		"proc-macro2 1.0.107",
		"windows-sys 0.61.2",
		"cc 1.12.0",
	]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /crates=5 missing=0/);
});

test("reports missing crates from cargo tree output", t => {
	const tree = [
		"omp-shell v19.8.6 (D:\\a\\senpi\\senpi\\upstream\\crates\\shell)",
		"windows-sys v0.61.2",
		"windows_aarch64_msvc v0.52.6",
	].join("\r\n");
	const result = checkTree(t, tree, ["omp-shell 19.8.6", "windows-sys 0.61.2"]);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /Missing third-party notices for: windows_aarch64_msvc 0\.52\.6/);
});

test("rejects malformed cargo tree lines and trees missing omp-shell", t => {
	const badLine = checkTree(t, "omp-shell v19.8.6\nnot-a-crate-line\n", ["omp-shell 19.8.6"]);
	assert.equal(badLine.status, 1);
	assert.match(badLine.stderr, /Unrecognized cargo tree line/);

	const noRoot = checkTree(t, "windows-sys v0.61.2\n", ["windows-sys 0.61.2"]);
	assert.equal(noRoot.status, 1);
	assert.match(noRoot.stderr, /omp-shell/);
});

test("rejects a truncated resolve graph instead of dropping dependencies", t => {
	const result = check(t, credits, nodes.filter(node => node.id !== "runtime"));
	assert.equal(result.status, 1);
	assert.match(result.stderr, /metadata for runtime/);
});
