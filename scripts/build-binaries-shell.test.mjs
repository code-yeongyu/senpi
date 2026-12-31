import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";
import { runReleaseDriver, writeReleaseInputs } from "./build-binaries-staging.test-support.mjs";
import { candidatePin, npmServing, publish, tempDir, writeArtifacts, writeCheckout, writeFakeCommand } from "./shell-package.test-support.mjs";
import { describeFile, SHELL_TARGETS, shellExecutables } from "./shell-pin.mjs";

const SCRIPTS = ["stage-bundled-shell.mjs", "shell-artifact-verify.mjs", "shell-pack.mjs", "shell-pin.mjs", "npm-pack-json.mjs"];
const PACKAGE_FILES = ["LICENSE", "THIRD-PARTY-NOTICES.txt", "bash.exe", "manifest.json", "sh.exe", "tools/timeout.exe"];

/**
 * Stage, archive, extract and smoke `platform` with the driver's own commands in a checkout that pins `published`, on a
 * machine that says it is x64 Windows. `tar` or `unzip` on PATH can be replaced through `tools`.
 */
function release(t, { platform = "windows-x64", published, tarballs = {}, leftover, tools = {} }) {
	const root = tempDir(t);
	const file = writeReleaseInputs(root, platform);
	writeCheckout(root, SCRIPTS, { ...candidatePin, published });
	file("scripts/smoke-standalone-binary.mjs", "");
	file("packages/pty/runtime/windows-process-list.jscript", "listing");
	const binary = `release/${platform}/${platform.startsWith("windows-") ? "pi.exe" : "pi"}`;
	file(binary, "");
	chmodSync(join(root, binary), 0o755);
	if (leftover) file(`release/${platform}/${leftover}`, "leftover");
	const PATH = npmServing({ dir: root, tarballs });
	writeFakeCommand(join(root, "bin"), "uname", 'console.log(process.argv[2] === "-s" ? "MINGW64_NT" : "x86_64");');
	for (const [name, source] of Object.entries(tools)) writeFakeCommand(join(root, "bin"), name, source);
	const result = runReleaseDriver(root, { platform, env: { PATH } });
	const extracted = join(root, "release", platform);
	const list = () => {
		const archive = platform.startsWith("windows-") ? ["unzip", ["-Z1", `pi-${platform}.zip`]] : ["tar", ["-tzf", `pi-${platform}.tar.gz`]];
		return execFileSync(...archive, { cwd: join(root, "release"), encoding: "utf8" }).split("\n").map((path) => path.replace(/^pi\//, "")).filter((path) => /native\/shell\/.*[^/]$/.test(path)).sort();
	};
	return { ...result, extracted, list };
}

/** Fixture artifacts whose programs are scripts this machine can run as if they were the shell. */
function runnableShells(t, { bash = 'exec bash "$@"', sh = 'exec sh "$@"' } = {}) {
	return publish(t, writeArtifacts(join(tempDir(t), "artifacts"), { "bash.exe": `#!/bin/sh\n${bash}\n`, "sh.exe": `#!/bin/sh\n${sh}\n` }));
}

test("a Windows archive carries the pinned shell, and the host smoke runs it", (t) => {
	const registry = runnableShells(t);
	const { status, stdout, stderr, extracted, list } = release(t, registry);
	assert.equal(status, 0, stderr);
	assert.deepEqual(list(), PACKAGE_FILES.map((file) => `native/shell/win32-x64/${file}`));
	for (const file of shellExecutables("win32-x64")) {
		assert.deepEqual(describeFile(join(extracted, "native/shell/win32-x64", file)), registry.published.artifacts["win32-x64"].files[file]);
	}
	assert.equal(readFileSync(join(extracted, "native/windows-process-list.jscript"), "utf8"), "listing");
	assert.match(stdout, /bundled shell smoke OK/);
});

test("the host smoke fails on a shell that prints something else or loses the exit status", (t) => {
	for (const [programs, message] of [
		[{ bash: "echo wrong" }, /bash\.exe printed 'wrong' \(expected ok\), sh\.exe exited 23/],
		[{ sh: "exit 0" }, /bash\.exe printed 'ok' \(expected ok\), sh\.exe exited 0 \(expected 23\)/],
	]) {
		const { status, stderr } = release(t, runnableShells(t, programs));
		assert.notEqual(status, 0);
		assert.match(stderr, message);
	}
});

test("an archive built before the first publication ships without a shell", (t) => {
	const { status, stdout, stderr, list, extracted } = release(t, { published: null });
	assert.equal(status, 0, stderr);
	assert.deepEqual(list(), []);
	assert.equal(existsSync(join(extracted, "native/shell")), false);
	assert.match(stdout, /publishes no shell for .* yet/);
	assert.doesNotMatch(stdout, /bundled shell smoke/);
});

test("an archive that lost a byte of the shell on its way fails the build", (t) => {
	const unzip = `
const { execFileSync } = require("node:child_process");
execFileSync("unzip", process.argv.slice(2), { env: { ...process.env, PATH: process.env.PATH.split(${JSON.stringify(delimiter)}).slice(1).join(${JSON.stringify(delimiter)}) } });
require("node:fs").truncateSync("native/shell/win32-x64/bash.exe", 5);
`;
	const { status, stderr } = release(t, { ...runnableShells(t), tools: { unzip } });
	assert.notEqual(status, 0);
	assert.match(stderr, /win32-x64: bash\.exe size is 5, expected \d+/);
});

test("a Linux archive carries its own shell once the pin has one", (t) => {
	const pin = { ...candidatePin, candidate: { ...candidatePin.candidate, targets: SHELL_TARGETS } };
	const artifacts = writeArtifacts(join(tempDir(t), "artifacts"), { bash: '#!/bin/sh\nexec sh "$@"\n' }, pin);
	const { status, stderr, list, extracted } = release(t, { ...publish(t, artifacts, pin), platform: "linux-x64" });
	assert.equal(status, 0, stderr);
	assert.deepEqual(list(), ["LICENSE", "THIRD-PARTY-NOTICES.txt", "bash", "manifest.json"].map((file) => `native/shell/linux-x64/${file}`));
	assert.equal(execFileSync(join(extracted, "native/shell/linux-x64/bash"), ["-c", "echo ran"], { encoding: "utf8" }), "ran\n");
});

test("no other archive carries a Windows shell", (t) => {
	const registry = runnableShells(t);
	const clean = release(t, { ...registry, platform: "linux-x64" });
	assert.equal(clean.status, 0, clean.stderr);
	assert.deepEqual(clean.list(), []);
	const mixed = release(t, { ...registry, platform: "linux-x64", leftover: "native/shell/win32-x64/bash.exe" });
	assert.notEqual(mixed.status, 0);
	assert.match(mixed.stderr, /native\/shell holds win32-x64, native\/shell\/pin\.json allows none/);
});
