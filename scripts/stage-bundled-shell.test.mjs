import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { COMMIT, candidatePin, editJson, npmServing, OTHER_COMMIT, publish, tamper, tempDir, writeCheckout } from "./shell-package.test-support.mjs";
import { describeFile, shellExecutables, targetsOf } from "./shell-pin.mjs";

const SCRIPTS = ["stage-bundled-shell.mjs", "shell-artifact-verify.mjs", "shell-pack.mjs", "shell-pin.mjs", "npm-pack-json.mjs"];
const PACKAGE_FILES = ["LICENSE", "THIRD-PARTY-NOTICES.txt", "bash.exe", "manifest.json", "sh.exe", "tools"];

/** A checkout that pins `published`, and a way to run the staging command there against a registry of `tarballs`. */
function staging(t, { published, tarballs }) {
	const dir = tempDir(t);
	const checkout = writeCheckout(join(dir, "checkout"), SCRIPTS, { ...candidatePin, published });
	const dest = join(dir, "dest");
	const PATH = npmServing({ dir, tarballs });
	const run = (...args) =>
		spawnSync(process.execPath, [join(checkout, "scripts/stage-bundled-shell.mjs"), "--dest", dest, ...args], { encoding: "utf8", env: { ...process.env, PATH } });
	return { checkout, dest, run, shells: join(dest, "native/shell") };
}

test("stages the registry's pinned bytes for the asked targets and verifies them", (t) => {
	const registry = publish(t);
	const { run, shells } = staging(t, registry);
	for (const targets of [["win32-x64"], targetsOf(registry.published)]) {
		mkdirSync(join(shells, "win32-x64"), { recursive: true });
		writeFileSync(join(shells, "win32-x64/stale.exe"), "from an earlier version");
		const staged = run("--targets", targets.join(), "--from-registry");
		assert.equal(staged.status, 0, staged.stderr);
		assert.deepEqual(readdirSync(shells).sort(), [...targets].sort());
		for (const target of targets) {
			assert.deepEqual(readdirSync(join(shells, target)).sort(), PACKAGE_FILES);
			for (const file of shellExecutables(target)) assert.deepEqual(describeFile(join(shells, target, file)), registry.published.artifacts[target].files[file]);
		}
		const verified = run("--targets", targets.join(), "--verify");
		assert.equal(verified.status, 0, verified.stderr);
	}
});

test("stages nothing when npm serves other bytes or another commit than the pin", (t) => {
	const byte = publish(t);
	let served;
	tamper(t, byte.tarballs, "win32-x64", (dir) => {
		writeFileSync(join(dir, "bash.exe"), "win32-x64 bash.exE");
		served = describeFile(join(dir, "bash.exe")).sha256;
	});
	const commit = publish(t);
	tamper(t, commit.tarballs, "win32-x64", (dir) => editJson(join(dir, "manifest.json"), (manifest) => (manifest.upstream.commit = OTHER_COMMIT)));
	for (const [registry, message] of [
		[byte, `win32-x64: bash.exe sha256 is ${served}, expected ${byte.published.artifacts["win32-x64"].files["bash.exe"].sha256}`],
		[commit, `win32-x64: built from commit ${OTHER_COMMIT}, expected ${COMMIT}`],
	]) {
		const { run, dest } = staging(t, registry);
		const result = run("--targets", "win32-x64", "--from-registry");
		assert.equal(result.status, 1);
		assert.ok(result.stderr.includes(message), result.stderr);
		assert.equal(existsSync(dest), false);
	}
});

test("stages the installed package only when it holds the pinned bytes", (t) => {
	const registry = publish(t);
	const { checkout, run, dest, shells } = staging(t, registry);
	const missing = run("--targets", "win32-arm64", "--from-node-modules");
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /Cannot find module '@code-yeongyu\/senpi-shell-win32-arm64\/package\.json'/);

	const source = staging(t, registry);
	assert.equal(source.run("--targets", "win32-arm64", "--from-registry").status, 0);
	const installed = join(checkout, "node_modules/@code-yeongyu/senpi-shell-win32-arm64");
	cpSync(join(source.shells, "win32-arm64"), installed, { recursive: true });
	writeFileSync(join(installed, "package.json"), "{}");
	assert.equal(run("--targets", "win32-arm64", "--from-node-modules").status, 0);
	assert.deepEqual(readdirSync(join(shells, "win32-arm64")).sort(), PACKAGE_FILES);

	rmSync(dest, { recursive: true });
	truncateSync(join(installed, "sh.exe"), 3);
	const damaged = run("--targets", "win32-arm64", "--from-node-modules");
	assert.equal(damaged.status, 1);
	assert.match(damaged.stderr, /win32-arm64: sh\.exe size is 3, expected 18/);
	assert.equal(existsSync(dest), false);
});

test("--verify refuses a tree that is not exactly the pinned shells of its targets", (t) => {
	const cases = [
		["a truncated program", (dir) => truncateSync(join(dir, "win32-x64/bash.exe"), 17), /win32-x64: bash\.exe size is 17, expected 18/],
		["no licence", (dir) => rmSync(join(dir, "win32-x64/LICENSE")), /win32-x64: missing LICENSE/],
		["another target beside it", (dir) => mkdirSync(join(dir, "win32-arm64")), /holds win32-arm64,win32-x64, native\/shell\/pin\.json allows win32-x64/],
		["no shell", (dir) => rmSync(dir, { recursive: true }), /holds no shell, native\/shell\/pin\.json allows win32-x64/],
	];
	const registry = publish(t);
	for (const [name, change, message] of cases) {
		const { run, shells } = staging(t, registry);
		assert.equal(run("--targets", "win32-x64", "--from-registry").status, 0);
		change(shells);
		const result = run("--targets", "win32-x64", "--verify");
		assert.equal(result.status, 1, name);
		assert.match(result.stderr, message, name);
	}
});

test("while nothing is published, staging succeeds without a shell and --verify refuses a tree that holds one", (t) => {
	const { run, dest, shells } = staging(t, { published: null, tarballs: {} });
	for (const mode of ["--from-registry", "--from-node-modules", "--verify"]) {
		const result = run("--targets", "win32-x64", mode);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /publishes no shell for .* yet/);
		assert.equal(existsSync(dest), false);
	}
	mkdirSync(join(shells, "win32-x64"), { recursive: true });
	const leftover = run("--targets", "win32-x64", "--verify");
	assert.equal(leftover.status, 1);
	assert.match(leftover.stderr, /holds win32-x64, native\/shell\/pin\.json allows none/);
});

test("refuses an unknown target and anything but one mode", (t) => {
	const { run } = staging(t, { published: null, tarballs: {} });
	const unknown = run("--targets", "sunos-x64", "--from-registry");
	assert.equal(unknown.status, 1);
	assert.match(unknown.stderr, /unknown target sunos-x64/);
	for (const modes of [[], ["--from-registry", "--verify"]]) {
		const result = run("--targets", "win32-x64", ...modes);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /usage/);
	}
});
