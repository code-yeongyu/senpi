import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, writeFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import test from "node:test";
import { packShells } from "./shell-pack.mjs";
import {
	COMMIT, candidatePin, editJson, OTHER_COMMIT, tempDir, writeArtifacts, writeCheckout, writeFakeCommand,
} from "./shell-package.test-support.mjs";
import { verifyPublishedShells } from "./shell-artifact-verify.mjs";
import { describeFile } from "./shell-pin.mjs";

const SCRIPTS = ["shell-artifact-verify.mjs", "shell-pin.mjs", "npm-pack-json.mjs"];

/** Pack fixture artifacts; returns the pin's `published` record for them and the tarball npm serves per package name. */
function publish(t) {
	const dir = tempDir(t);
	const rows = packShells({ artifacts: writeArtifacts(join(dir, "artifacts")), out: join(dir, "npm"), pin: candidatePin });
	return {
		published: { ...candidatePin.candidate, artifacts: Object.fromEntries(rows.map(({ arch, files }) => [arch, { files }])) },
		tarballs: Object.fromEntries(rows.map(({ name, tarball }) => [name, tarball])),
	};
}

/** Replace the served tarball of `target` with one whose package directory was changed. */
function tamper(t, tarballs, target, change) {
	const dir = tempDir(t);
	const name = `@code-yeongyu/senpi-shell-${target}`;
	execFileSync("tar", ["-xzf", tarballs[name], "-C", dir]);
	change(join(dir, "package"));
	execFileSync("tar", ["-czf", tarballs[name], "-C", dir, "package"]);
}

const serve = (tarballs) => ({ name, dir }) => {
	const copy = join(dir, basename(tarballs[name]));
	copyFileSync(tarballs[name], copy);
	return { tarball: copy, hasProvenance: true };
};

/** Run the command in a checkout that pins `published`, with an npm on PATH that serves `tarballs`. */
function runVerify(t, { published, tarballs, unattested = "none" }) {
	const dir = tempDir(t);
	const checkout = writeCheckout(dir, SCRIPTS, { ...candidatePin, candidate: null, published });
	writeFakeCommand(join(dir, "bin"), "npm", `
const { basename, join } = require("node:path");
const [command, spec, ...rest] = process.argv.slice(2);
const at = spec.lastIndexOf("@");
const tarball = ${JSON.stringify(tarballs)}[spec.slice(0, at)];
if (spec.slice(at + 1) !== "1.2.3" || !tarball) { console.error("npm error code E404"); process.exit(1); }
if (command === "view") { if (!spec.includes("${unattested}")) console.log("{}"); process.exit(0); }
require("node:fs").copyFileSync(tarball, join(rest[rest.indexOf("--pack-destination") + 1], basename(tarball)));
console.log(JSON.stringify([{ filename: basename(tarball) }]));
`);
	return spawnSync(process.execPath, [join(checkout, "scripts/shell-artifact-verify.mjs")], {
		encoding: "utf8",
		env: { ...process.env, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}` },
	});
}

test("returns each target's extracted package when the registry serves the pinned bytes", (t) => {
	const { published, tarballs } = publish(t);
	const dirs = verifyPublishedShells({ published, dir: tempDir(t), fetchPackage: serve(tarballs) });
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
