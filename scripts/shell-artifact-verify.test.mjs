import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import test from "node:test";
import {
	COMMIT, candidatePin, editJson, npmServing, OTHER_COMMIT, publish, tamper, tempDir, writeCheckout,
} from "./shell-package.test-support.mjs";
import { verifyPublishedShells } from "./shell-artifact-verify.mjs";
import { describeFile } from "./shell-pin.mjs";

const SCRIPTS = ["shell-artifact-verify.mjs", "shell-pin.mjs", "npm-pack-json.mjs"];

/** Run the command in a checkout that pins `published`, with an npm on PATH that serves `tarballs`; `guard` sees every npm and tar call first. */
function runVerify(t, { published, tarballs, unattested, guard }) {
	const dir = tempDir(t);
	const checkout = writeCheckout(dir, SCRIPTS, { ...candidatePin, candidate: null, published });
	const served = npmServing({ dir, tarballs, unattested });
	return spawnSync(process.execPath, [join(checkout, "scripts/shell-artifact-verify.mjs")], {
		encoding: "utf8",
		env: { ...process.env, PATH: guard ? guard(dir, served) : served },
	});
}

test("returns each target's extracted package when the registry serves the pinned bytes", (t) => {
	const { published, tarballs } = publish(t);
	const fetchPackage = ({ name, dir }) => {
		copyFileSync(tarballs[name], join(dir, basename(tarballs[name])));
		return { tarball: join(dir, basename(tarballs[name])), hasProvenance: true };
	};
	const dirs = verifyPublishedShells({ published, dir: tempDir(t), fetchPackage });
	assert.deepEqual(Object.keys(dirs), ["win32-x64", "win32-arm64"]);
	for (const [target, dir] of Object.entries(dirs)) {
		assert.deepEqual(describeFile(join(dir, "bash.exe")), published.artifacts[target].files["bash.exe"]);
	}
});

test("the command passes on the pinned bytes and fails on each way npm can differ from the pin", (t) => {
	const clean = publish(t);
	const passed = runVerify(t, clean);
	assert.equal(passed.status, 0, passed.stderr);
	assert.match(passed.stdout, new RegExp(`npm serves the pinned bytes of 1\\.2\\.3 \\(${COMMIT}\\)`));

	const changedByte = publish(t);
	const pinned = changedByte.published.artifacts["win32-x64"].files["bash.exe"];
	let served;
	tamper(t, changedByte.tarballs, "win32-x64", (dir) => {
		writeFileSync(join(dir, "bash.exe"), "win32-x64 bash.exE");
		served = describeFile(join(dir, "bash.exe"));
	});
	const byte = runVerify(t, changedByte);
	assert.equal(byte.status, 1);
	assert.match(byte.stderr, new RegExp(`win32-x64: bash\\.exe sha256 is ${served.sha256}, expected ${pinned.sha256}`));

	const otherCommit = publish(t);
	tamper(t, otherCommit.tarballs, "win32-arm64", (dir) => editJson(join(dir, "manifest.json"), (manifest) => (manifest.upstream.commit = OTHER_COMMIT)));
	const commit = runVerify(t, otherCommit);
	assert.equal(commit.status, 1);
	assert.match(commit.stderr, new RegExp(`win32-arm64: built from commit ${OTHER_COMMIT}, expected ${COMMIT}`));

	const oneArch = publish(t);
	delete oneArch.tarballs["@code-yeongyu/senpi-shell-win32-arm64"];
	const half = runVerify(t, oneArch);
	assert.equal(half.status, 1);
	assert.match(half.stderr, /E404/);

	const unattested = runVerify(t, { ...clean, unattested: "arm64" });
	assert.equal(unattested.status, 1);
	assert.match(unattested.stderr, /win32-arm64: npm has no provenance for 1\.2\.3/);
});

// On Windows cmd starts npm and would split a path with spaces, and Git's tar takes the C: of a path for a host name.
test("npm and tar get no absolute path", (t) => {
	const guard = (dir, served) => {
		const bin = join(dir, "guard");
		mkdirSync(bin);
		for (const name of ["npm", "tar"]) {
			const refuse = `for arg in "$@"; do case "$arg" in /*) echo "${name} got the absolute path $arg" >&2; exit 9;; esac; done`;
			writeFileSync(join(bin, name), `#!/bin/sh\n${refuse}\nPATH="$SERVED_PATH" exec ${name} "$@"\n`.replace("$SERVED_PATH", served));
			chmodSync(join(bin, name), 0o755);
		}
		return [bin, served].join(delimiter);
	};
	const result = runVerify(t, { ...publish(t), guard });
	assert.equal(result.status, 0, result.stderr);
});

test("one wrong hex digit in the promotion fails the command", (t) => {
	const { published, tarballs } = publish(t);
	const record = published.artifacts["win32-arm64"].files["tools/timeout.exe"];
	record.sha256 = (record.sha256[0] === "0" ? "1" : "0") + record.sha256.slice(1);
	const result = runVerify(t, { published, tarballs });
	assert.equal(result.status, 1);
	assert.match(result.stderr, new RegExp(`win32-arm64: tools/timeout\\.exe sha256 is [0-9a-f]{64}, expected ${record.sha256}`));
});

test("a pin that publishes nothing has nothing to verify", (t) => {
	const result = runVerify(t, { published: null, tarballs: {} });
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /nothing to verify/);
});
