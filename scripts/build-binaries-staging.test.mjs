import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { releaseDriver, runReleaseDriver, writeReleaseInputs } from "./build-binaries-staging.test-support.mjs";

const PTY = "native/prebuilds/darwin-arm64/senpi_pty.darwin-arm64.node";
const GREP = "native/prebuilds/darwin-arm64/senpi_grep.darwin-arm64.node";
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

// Runs the release driver's real staging block for darwin-arm64 against a filesystem fixture. The fixture always
// carries a checked-in packages/pty prebuild whose bytes differ from the CI artifact's, so a staging block that
// reads it is caught.
function stage({ artifactPty, artifactGrep = "ci-built grep addon" }) {
	const root = mkdtempSync(join(tmpdir(), "senpi-release-staging-"));
	const file = writeReleaseInputs(root, "darwin-arm64");
	file(`packages/pty/${PTY}`, "checked-in pty addon");
	if (artifactPty !== undefined) file(`artifacts/${PTY}`, artifactPty);
	if (artifactGrep !== null) file(`artifacts/${GREP}`, artifactGrep);
	const copier = releaseDriver.indexOf("node \"../../scripts/copy-codemode-sidecar.mjs\" \"$OUTPUT_DIR/$platform\"");
	assert.ok(copier !== -1, "staging block no longer runs the codemode sidecar copier");
	assert.ok(copier < releaseDriver.indexOf("cp package.json \"$OUTPUT_DIR/$platform/\""), "package.json is copied before the sidecar");
	const result = runReleaseDriver(root, { platform: "darwin-arm64", until: "# Create archives", artifacts: join(root, "artifacts") });
	return { root, result, output: join(root, "release/darwin-arm64") };
}

it("stages a usable release closure before adding the archive package manifest", () => {
	// Given / When: the exact release staging commands run without compiling a binary.
	const { root, result, output } = stage({ artifactPty: "ci-built pty addon" });
	try {
		// Then the archive manifest exists and the closure runs without its source install.
		assert.equal(result.status, 0, result.stderr);
		assert.equal(JSON.parse(readFileSync(join(output, "package.json"))).name, "release-fixture");
		// senpi#3799: the compiled binary must ship the imagegen skill as a real file beside the
		// executable, never only inside Bun's embedded filesystem.
		assert.ok(existsSync(join(output, "skill", "SKILL.md")), "release staging must ship the imagegen skill beside the binary");
		rmSync(join(root, "node_modules"), { recursive: true });
		rmSync(join(root, "packages/senpi-codemode"), { recursive: true });
		assert.equal(createRequire(join(output, "entry.js"))("@code-yeongyu/senpi-codemode"), "loaded payload");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// senpi#7902: the archive shipped the checked-in darwin-arm64 PTY addon while npm shipped the CI-built one.
it("ships the CI artifact's PTY addon bytes, not the checked-in prebuild, and prints their sha256", () => {
	const { root, result, output } = stage({ artifactPty: "ci-built pty addon" });
	try {
		assert.equal(result.status, 0, result.stderr);
		const artifactSha = sha256(join(root, "artifacts", PTY));
		assert.notEqual(artifactSha, sha256(join(root, "packages/pty", PTY)));
		assert.equal(sha256(join(output, PTY)), artifactSha);
		assert.match(result.stdout, new RegExp(`native PTY darwin-arm64: sha256 ${artifactSha} `));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("--verify rejects an archive PTY addon whose bytes differ from the CI artifact", () => {
	const { root, result, output } = stage({ artifactPty: "ci-built pty addon" });
	try {
		assert.equal(result.status, 0, result.stderr);
		const verify = () => spawnSync(process.execPath, [
			join(root, "scripts/copy-native-pty-prebuilds.mjs"), "--verify",
			"--artifacts", join(root, "artifacts"), "--dest", output, "--targets", "darwin-arm64",
		], { encoding: "utf8" });
		assert.equal(verify().status, 0);
		writeFileSync(join(output, PTY), "checked-in pty addon");
		const tampered = verify();
		assert.notEqual(tampered.status, 0);
		assert.match(tampered.stderr, /does not match the native-prebuild-darwin-arm64 artifact's/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("fails the staging, rather than shipping the checked-in prebuild, when the CI artifact is missing", () => {
	const { root, result, output } = stage({ artifactPty: undefined });
	try {
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /missing CI-built native PTY prebuild for darwin-arm64: .*native-prebuild-darwin-arm64 artifact/);
		assert.equal(existsSync(join(output, PTY)), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// senpi#3527: the archive shipped no native grep addon, so a standalone binary's grep always ran the rg fallback.
it("ships the CI artifact's grep addon where the grep loader probes beside the executable", () => {
	const { root, result, output } = stage({ artifactPty: "ci-built pty addon" });
	try {
		assert.equal(result.status, 0, result.stderr);
		const artifactSha = sha256(join(root, "artifacts", GREP));
		assert.equal(sha256(join(output, GREP)), artifactSha);
		assert.match(result.stdout, new RegExp(`native grep darwin-arm64: sha256 ${artifactSha} `));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("fails the staging when the CI artifact has no grep addon for a required target", () => {
	const { root, result, output } = stage({ artifactPty: "ci-built pty addon", artifactGrep: null });
	try {
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /missing CI-built native grep prebuild for darwin-arm64: .*native-prebuild-darwin-arm64 artifact/);
		assert.equal(existsSync(join(output, GREP)), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
