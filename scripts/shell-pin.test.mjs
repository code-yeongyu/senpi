import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const script = join(root, "scripts/shell-pin.mjs");
const pinPath = join(root, "native/shell/pin.json");
const SENPI_MANIFEST = "packages/coding-agent/package.json";
const GENERATED = "packages/coding-agent/src/utils/bundled-shell-pin.generated.ts";
const tmp = process.env.TMPDIR ?? tmpdir();
const ARCHES = ["win32-x64", "win32-arm64"];
const EXECUTABLES = ["bash.exe", "sh.exe", "tools/timeout.exe"];

const readPin = (dir = root) => JSON.parse(readFileSync(join(dir, "native/shell/pin.json"), "utf8"));
const constantFor = (published) => `export const BUNDLED_SHELL_PIN = ${JSON.stringify(published)};\n`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Run the pin script of a checkout and return `{status, stdout, stderr}`. */
const runPin = (dir, ...args) => spawnSync(process.execPath, [join(dir, "scripts/shell-pin.mjs"), ...args], { cwd: dir, encoding: "utf8" });

function copyRepo(t) {
	const dir = mkdtempSync(join(tmp, "shell-pin-"));
	for (const path of ["scripts/shell-pin.mjs", "native/shell/pin.json", "native/shell/overlay", GENERATED, SENPI_MANIFEST]) {
		cpSync(join(root, path), join(dir, path), { recursive: true });
	}
	if (existsSync(join(root, "node_modules"))) symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "junction");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const shellPackages = (version) => Object.fromEntries(ARCHES.map((arch) => [`@code-yeongyu/senpi-shell-${arch}`, version]));

/** Make senpi in checkout `dir` depend on `optionalDependencies` and `dependencies` alone. */
function writeSenpiDependencies(dir, optionalDependencies, dependencies = {}) {
	writeFileSync(join(dir, SENPI_MANIFEST), JSON.stringify({ dependencies, optionalDependencies }));
}

/** A checkout whose pin holds one candidate, then `change(pin)`, with the constant and senpi's dependencies to match. */
function copyWithPin(t, change) {
	const dir = copyRepo(t);
	const pin = { ...readPin(dir), published: null, candidate: { commit: "a".repeat(40), tag: "v1", version: "1.0.0" } };
	change(pin);
	writeFileSync(join(dir, "native/shell/pin.json"), JSON.stringify(pin));
	writeFileSync(join(dir, GENERATED), constantFor(pin.published ?? null));
	writeSenpiDependencies(dir, pin.published ? shellPackages(pin.published.version) : {});
	return dir;
}

const publishedRecord = (version) => ({
	commit: "c".repeat(40),
	tag: "v1",
	version,
	artifacts: Object.fromEntries(
		ARCHES.map((arch) => [arch, { files: Object.fromEntries(EXECUTABLES.map((file) => [file, { sha256: "0".repeat(64), size: 1 }])) }]),
	),
});

if (process.versions.bun) await import("../packages/coding-agent/src/utils/bundled-shell-pin.generated.ts");

test("the committed pin is valid and names its build target", () => {
	const check = runPin(root, "--check");
	assert.equal(check.status, 0, check.stderr);
	const pin = readPin();
	assert.equal(runPin(root, "--build-target").stdout.trim(), (pin.candidate ?? pin.published).commit);
	assert.equal(readFileSync(join(root, GENERATED), "utf8"), constantFor(pin.published ?? null));
});

test("overlay sources contain the required programs", () => {
	for (const name of ["senpi-bash", "senpi-sh", "senpi-timeout"]) {
		assert.match(readFileSync(join(root, "native/shell/overlay", name, "main.rs"), "utf8"), /fn main/);
	}
});

test("regression: shell-pin temp copies are minimal and cleaned up", (t) => {
	const before = new Set(readdirSync(tmp));
	const sentinelDir = join(root, "packages/.senpi-runtime-regression");
	mkdirSync(sentinelDir, { recursive: true });
	writeFileSync(join(sentinelDir, "leak-sentinel"), "must not be copied");
	t.after(() => rmSync(sentinelDir, { recursive: true, force: true }));
	const dir = copyRepo(t);
	assert.equal(existsSync(join(dir, "packages/.senpi-runtime-regression")), false);
	const linked = existsSync(join(root, "node_modules"));
	assert.equal(existsSync(join(dir, "node_modules")) && lstatSync(join(dir, "node_modules")).isSymbolicLink(), linked);
	t.after(() => {
		assert.deepEqual(readdirSync(tmp).filter((name) => !before.has(name) && name.startsWith("shell-pin-")), []);
	});
});

test("--check refuses each broken pin and names the field", (t) => {
	const cases = [
		["no upstream repository", (pin) => delete pin.upstream.repo, /upstream\.repo missing/],
		["a tag instead of a commit", (pin) => (pin.candidate.commit = "v19.8.6"), /candidate\.commit invalid/],
		["a version that is not x.y.z", (pin) => (pin.candidate.version = "1.0"), /candidate\.version invalid/],
		["an unknown target", (pin) => (pin.candidate.targets = ["win32-x64", "win32-arm64", "sunos-x64"]), /candidate\.targets invalid/],
		["a target list without both Windows ones", (pin) => (pin.candidate.targets = ["win32-x64", "linux-x64"]), /candidate\.targets invalid/],
		["neither record", (pin) => (pin.candidate = null), /candidate or published required/],
		["a candidate that does not exceed the published version", (pin) => (pin.published = publishedRecord(pin.candidate.version)), /candidate\.version must exceed published\.version/],
		["one published arch", (pin) => {
			pin.published = publishedRecord("0.9.0");
			delete pin.published.artifacts["win32-arm64"];
		}, /published\.artifacts arches invalid/],
		["a published arch without one executable", (pin) => {
			pin.published = publishedRecord("0.9.0");
			delete pin.published.artifacts["win32-x64"].files["sh.exe"];
		}, /published\.artifacts\.win32-x64\.files invalid/],
		["a published digest that is not a sha256", (pin) => {
			pin.published = publishedRecord("0.9.0");
			pin.published.artifacts["win32-arm64"].files["bash.exe"].sha256 = "abc";
		}, /published\.artifacts\.win32-arm64\.files\.bash\.exe metadata invalid/],
	];
	for (const [name, change, message] of cases) {
		const result = runPin(copyWithPin(t, change), "--check");
		assert.equal(result.status, 1, name);
		assert.match(result.stderr, message, name);
	}
});

test("--check accepts a published record, alone and below a newer candidate", (t) => {
	for (const change of [
		(pin) => Object.assign(pin, { published: publishedRecord("1.0.0"), candidate: null }),
		(pin) => Object.assign(pin, { published: publishedRecord("0.9.10"), candidate: { ...pin.candidate, version: "0.10.0" } }),
	]) {
		const result = runPin(copyWithPin(t, change), "--check");
		assert.equal(result.status, 0, result.stderr);
	}
});

test("--check refuses senpi dependencies that are not the published shell", (t) => {
	const x64 = "@code-yeongyu/senpi-shell-win32-x64";
	const publishedPin = (pin) => Object.assign(pin, { published: publishedRecord("1.0.0"), candidate: null });
	for (const [change, optional, required, message] of [
		[publishedPin, { ...shellPackages("1.0.0"), [x64]: "0.9.0" }, {}, /senpi-shell-win32-x64 is 0\.9\.0, native\/shell\/pin\.json publishes 1\.0\.0/],
		[publishedPin, { ...shellPackages("1.0.0"), [x64]: "^1.0.0" }, {}, /senpi-shell-win32-x64 is \^1\.0\.0/],
		[publishedPin, { [x64]: "1.0.0" }, {}, /senpi-shell-win32-arm64 is absent, native\/shell\/pin\.json publishes 1\.0\.0/],
		[publishedPin, shellPackages("1.0.0"), { [x64]: "1.0.0" }, /senpi-shell-win32-x64 must be an optional dependency/],
		[() => {}, shellPackages("1.0.0"), {}, /senpi-shell-win32-x64 is 1\.0\.0, native\/shell\/pin\.json publishes none/],
	]) {
		const dir = copyWithPin(t, change);
		writeSenpiDependencies(dir, optional, required);
		const result = runPin(dir, "--check");
		assert.equal(result.status, 1);
		assert.match(result.stderr, message);
	}
});

test("--check refuses an overlay edit and a stale generated constant", (t) => {
	const overlay = copyRepo(t);
	writeFileSync(join(overlay, "native/shell/overlay/senpi-sh/main.rs"), "\n", { flag: "a" });
	const edited = runPin(overlay, "--check");
	assert.equal(edited.status, 1);
	assert.match(edited.stderr, /overlay\.sha256 mismatch/);
	const constant = copyRepo(t);
	writeFileSync(join(constant, GENERATED), "export const BUNDLED_SHELL_PIN = {};\n");
	const stale = runPin(constant, "--check");
	assert.equal(stale.status, 1);
	assert.match(stale.stderr, /generated constant differs from published/);
});

test("--print writes strings bare and everything else as JSON", (t) => {
	const dir = copyWithPin(t, () => {});
	const pin = readPin(dir);
	assert.equal(runPin(dir, "--print", "candidate.version").stdout, `${pin.candidate.version}\n`);
	assert.equal(runPin(dir, "--print", "candidate").stdout, `${JSON.stringify(pin.candidate)}\n`);
	assert.equal(runPin(dir, "--print", "published").stdout, "null\n");
	const unknown = runPin(dir, "--print", "candidate.nope");
	assert.equal(unknown.status, 1);
	assert.match(unknown.stderr, /unknown field candidate\.nope/);
});

test("--build-target falls back to the published commit when there is no candidate", (t) => {
	const dir = copyWithPin(t, (pin) => Object.assign(pin, { published: publishedRecord("1.0.0"), candidate: null }));
	assert.equal(runPin(dir, "--build-target").stdout, `${"c".repeat(40)}\n`);
});

test("--write-constant writes the published record the resolver compiles in", (t) => {
	const dir = copyWithPin(t, (pin) => Object.assign(pin, { published: publishedRecord("1.0.0"), candidate: null }));
	writeFileSync(join(dir, GENERATED), "stale");
	assert.equal(runPin(dir, "--write-constant").status, 0);
	assert.equal(readFileSync(join(dir, GENERATED), "utf8"), constantFor(publishedRecord("1.0.0")));
});

test("--write-manifest records the commit, the overlay and every executable", (t) => {
	const dir = mkdtempSync(join(tmp, "shell-manifest-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "tools"));
	for (const file of EXECUTABLES) writeFileSync(join(dir, file), `bytes of ${file}`);
	const written = runPin(root, "--write-manifest", "--dir", dir, "--target", "win32-arm64");
	assert.equal(written.status, 0, written.stderr);
	const pin = readPin();
	assert.deepEqual(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")), {
		name: "senpi-bash",
		target: "win32-arm64",
		upstream: { repo: pin.upstream.repo, commit: (pin.candidate ?? pin.published).commit },
		overlaySha256: pin.overlay.sha256,
		files: Object.fromEntries(EXECUTABLES.map((file) => [file, { sha256: sha256(`bytes of ${file}`), size: `bytes of ${file}`.length }])),
	});
	const target = runPin(root, "--write-manifest", "--dir", dir, "--target", "sunos-x64");
	assert.equal(target.status, 1);
	assert.match(target.stderr, /invalid target/);
	rmSync(join(dir, "sh.exe"));
	const missing = runPin(root, "--write-manifest", "--dir", dir, "--target", "win32-x64");
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /missing sh\.exe/);
});

test("--assert-checkout refuses another commit and names both", () => {
	const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const result = runPin(root, "--assert-checkout", root);
	assert.equal(result.status, 1);
	const pin = readPin();
	assert.match(result.stderr, new RegExp(`checkout ${head} does not match ${(pin.candidate ?? pin.published).commit}`));
});

test("--assert-checkout accepts a checkout at the build target", (t) => {
	const dir = copyWithPin(t, (pin) => {
		pin.candidate.commit = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	});
	const result = runPin(dir, "--assert-checkout", root);
	assert.equal(result.status, 0, result.stderr);
});

test("an unknown command fails with usage", () => {
	const result = runPin(root, "--nope");
	assert.equal(result.status, 1);
	assert.match(result.stderr, /usage/);
});

test("pin CLI resolves the checkout path from a file URL with spaces and a native drive prefix", (t) => {
	const dir = mkdtempSync(join(tmp, "shell pin "));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	cpSync(script, join(dir, "scripts/shell-pin.mjs"));
	cpSync(pinPath, join(dir, "native/shell/pin.json"));
	const pin = readPin();
	assert.equal(runPin(dir, "--build-target").stdout.trim(), (pin.candidate ?? pin.published).commit);
});
