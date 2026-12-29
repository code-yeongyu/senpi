import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { COMMIT, candidatePin, editJson, OTHER_COMMIT, publish, tempDir, writeArtifacts, writeCheckout } from "./shell-package.test-support.mjs";
import { describeFile, SHELL_TARGETS, shellExecutables } from "./shell-pin.mjs";

const SCRIPTS = ["shell-pack.mjs", "shell-artifact-verify.mjs", "shell-pin.mjs", "npm-pack-json.mjs"];

/** Run the pack command in a checkout that pins `pin`, on artifacts changed by `change(artifactsDir)`. */
function pack(t, { change = () => {}, pin = candidatePin } = {}) {
	const dir = tempDir(t);
	const artifacts = writeArtifacts(join(dir, "artifacts"), {}, pin.candidate ? pin : undefined);
	change(artifacts);
	const checkout = writeCheckout(join(dir, "checkout"), SCRIPTS, pin);
	const out = join(dir, "out");
	const result = spawnSync(process.execPath, [join(checkout, "scripts/shell-pack.mjs"), "--artifacts", artifacts, "--out", out], { encoding: "utf8" });
	return { ...result, artifacts, out };
}

test("packs the artifacts' own bytes as two os/cpu-gated packages at the candidate version", (t) => {
	const { status, stdout, stderr, artifacts } = pack(t);
	assert.equal(status, 0, stderr);
	const rows = stdout.trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(rows.map(({ arch, version }) => [arch, version]), [["win32-x64", "1.2.3"], ["win32-arm64", "1.2.3"]]);
	for (const { arch, name, tarball, files } of rows) {
		const unpacked = tempDir(t);
		execFileSync("tar", ["-xzf", tarball, "-C", unpacked]);
		const manifest = JSON.parse(readFileSync(join(unpacked, "package/package.json"), "utf8"));
		assert.deepEqual(
			{ name: manifest.name, version: manifest.version, os: manifest.os, cpu: manifest.cpu, access: manifest.publishConfig.access },
			{ name: `@code-yeongyu/senpi-shell-${arch}`, version: "1.2.3", os: ["win32"], cpu: [arch.slice("win32-".length)], access: "public" },
		);
		assert.equal(name, manifest.name);
		assert.ok(!manifest.scripts && !manifest.dependencies, "an install of the shell runs and pulls in nothing");
		assert.deepEqual(readdirSync(join(unpacked, "package")).sort(), ["LICENSE", "THIRD-PARTY-NOTICES.txt", "bash.exe", "manifest.json", "package.json", "sh.exe", "tools"]);
		for (const file of shellExecutables(arch)) {
			assert.deepEqual(describeFile(join(unpacked, "package", file)), files[file]);
			assert.deepEqual(files[file], describeFile(join(artifacts, arch, file)));
		}
	}
});

test("packs every target the candidate names, and one program for a system that is not Windows", (t) => {
	const pin = { ...candidatePin, candidate: { ...candidatePin.candidate, targets: SHELL_TARGETS } };
	const { status, stdout, stderr } = pack(t, { pin, change: (dir) => SHELL_TARGETS.map((target) => chmodSync(join(dir, target, shellExecutables(target)[0]), 0o644)) });
	assert.equal(status, 0, stderr);
	const rows = stdout.trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(rows.map(({ arch }) => arch), SHELL_TARGETS);
	for (const { arch, tarball, files } of rows) {
		assert.deepEqual(Object.keys(files), shellExecutables(arch));
		const unpacked = tempDir(t);
		execFileSync("tar", ["-xzf", tarball, "-C", unpacked]);
		assert.equal(statSync(join(unpacked, "package", shellExecutables(arch)[0])).mode & 0o111, 0o111, "the program can be run");
		const { os, cpu, libc } = JSON.parse(readFileSync(join(unpacked, "package/package.json"), "utf8"));
		// The Linux build needs glibc; npm leaves it out on Alpine.
		assert.deepEqual([`${os}-${cpu}`, libc], [arch, arch.startsWith("linux-") ? ["glibc"] : undefined]);
	}
});

test("refuses anything but both tested artifacts of the pinned build, before it writes a tarball", (t) => {
	const manifest = (dir, target) => join(dir, target, "manifest.json");
	const cases = [
		["another commit", (dir) => editJson(manifest(dir, "win32-arm64"), (m) => (m.upstream.commit = OTHER_COMMIT)), new RegExp(`win32-arm64: built from commit ${OTHER_COMMIT}, expected ${COMMIT}`)],
		["another size", (dir) => writeFileSync(join(dir, "win32-x64/bash.exe"), "longer than the manifest says"), /win32-x64: bash\.exe size is 29, expected 18/],
		["another digest of the same size", (dir) => writeFileSync(join(dir, "win32-x64/sh.exe"), "x".repeat("win32-x64 sh.exe".length)), /win32-x64: sh\.exe sha256 is [0-9a-f]{64}, expected [0-9a-f]{64}/],
		["one arch", (dir) => rmSync(join(dir, "win32-arm64"), { recursive: true }), /win32-arm64: no artifact at .*all targets form one release/],
		["swapped arches", (dir) => editJson(manifest(dir, "win32-x64"), (m) => (m.target = "win32-arm64")), /win32-x64: the artifact was built for win32-arm64/],
		["another overlay", (dir) => editJson(manifest(dir, "win32-x64"), (m) => (m.overlaySha256 = "f".repeat(64))), /win32-x64: built with overlay f{64}, the pin has e{64}/],
		["no notices", (dir) => rmSync(join(dir, "win32-arm64/THIRD-PARTY-NOTICES.txt")), /win32-arm64: missing THIRD-PARTY-NOTICES\.txt/],
		["no manifest", (dir) => rmSync(manifest(dir, "win32-x64")), /win32-x64: missing manifest\.json/],
	];
	for (const [name, change, message] of cases) {
		const { status, stdout, stderr, out } = pack(t, { change });
		assert.equal(status, 1, name);
		assert.match(stderr, message, name);
		assert.equal(stdout, "", name);
		assert.equal(existsSync(out), false, name);
	}
});

test("refuses a pin without a candidate: a published version is never packed again", (t) => {
	const { status, stderr } = pack(t, { pin: { ...candidatePin, candidate: null, published: { ...candidatePin.candidate, artifacts: {} } } });
	assert.equal(status, 1);
	assert.match(stderr, /has no candidate to pack/);
});

test("the templates pair each target with its own package name and directory", () => {
	for (const target of SHELL_TARGETS) {
		const template = JSON.parse(readFileSync(new URL(`../native/shell/packages/${target}/package.json`, import.meta.url), "utf8"));
		assert.equal(template.repository.directory, `native/shell/packages/${target}`);
		assert.equal(template.repository.url, "git+https://github.com/code-yeongyu/senpi.git", "npm provenance requires the building repository");
	}
});

const restamp = (tarball, version, env = {}, ...extra) =>
	spawnSync(process.execPath, [join(import.meta.dirname, "shell-pack.mjs"), "--restamp", tarball, "--version", version, ...extra], {
		encoding: "utf8",
		env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, ...env },
	});

test("--restamp changes the version and nothing else", (t) => {
	const { published, tarballs } = publish(t);
	const tarball = tarballs["@code-yeongyu/senpi-shell-win32-x64"];
	const result = restamp(tarball, "1.2.4");
	assert.equal(result.status, 0, result.stderr);
	const [before, after] = [tarball, result.stdout.trim()].map((file) => {
		const dir = tempDir(t);
		execFileSync("tar", ["-xzf", file, "-C", dir]);
		return join(dir, "package");
	});
	const manifests = [before, after].map((dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")));
	assert.deepEqual(manifests[1], { ...manifests[0], version: "1.2.4" });
	assert.deepEqual(readdirSync(after, { recursive: true }).sort(), readdirSync(before, { recursive: true }).sort());
	for (const file of shellExecutables("win32-x64")) assert.deepEqual(describeFile(join(after, file)), published.artifacts["win32-x64"].files[file]);
});

test("--restamp refuses a publish credential, any other flag, the same version and a version that is not x.y.z", (t) => {
	const { tarballs } = publish(t);
	const tarball = tarballs["@code-yeongyu/senpi-shell-win32-x64"];
	const before = readdirSync(dirname(tarball));
	for (const [args, message] of [
		[["1.2.4", { NODE_AUTH_TOKEN: "x" }], /refusing to restamp while NODE_AUTH_TOKEN is set/],
		[["1.2.4", { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x" }], /refusing to restamp while ACTIONS_ID_TOKEN_REQUEST_TOKEN is set/],
		[["1.2.4", { "npm_config_//registry.npmjs.org/:_authToken": "x" }], /refusing to restamp while npm_config_/],
		[["1.2.4", {}, "--provenance"], /usage/],
		[["1.2.3"], /already is version 1\.2\.3/],
		[["latest"], /version latest is not x\.y\.z/],
	]) {
		const result = restamp(tarball, ...args);
		assert.equal(result.status, 1);
		assert.match(result.stderr, message);
	}
	assert.deepEqual(readdirSync(dirname(tarball)), before);
});
