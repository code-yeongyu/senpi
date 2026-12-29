#!/usr/bin/env node

// The registry's bytes equal the pin: every package of `published` in native/shell/pin.json is downloaded, and its
// commit and executables must be the recorded ones and npm must hold its provenance. shell-pin-verify.yml runs this on the pull request that promotes a
// candidate, so a wrong commit, a changed byte or a version with one arch cannot reach a release (mergePin in
// specs/tla/shell-pin-chain.tla.ts).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseNpmPackJson } from "./npm-pack-json.mjs";
import { describeFile, isMainScript, readShellPin, shellExecutables, shellPackageName, targetsOf } from "./shell-pin.mjs";

export function readShellManifest(dir, target) {
	const path = join(dir, "manifest.json");
	if (!existsSync(path)) throw new Error(`${target}: missing manifest.json`);
	return JSON.parse(readFileSync(path, "utf8"));
}

/** Refuse a shell directory built from another commit, or whose executables are not `files` ({sha256, size} by name). */
export function assertShellDirectory({ dir, target, commit, files }) {
	const built = readShellManifest(dir, target).upstream?.commit;
	if (built !== commit) throw new Error(`${target}: built from commit ${built}, expected ${commit}`);
	for (const file of shellExecutables(target)) {
		const path = join(dir, file);
		if (!existsSync(path)) throw new Error(`${target}: missing ${file}`);
		const actual = describeFile(path);
		for (const field of ["size", "sha256"]) {
			const expected = files?.[file]?.[field];
			if (actual[field] !== expected) throw new Error(`${target}: ${file} ${field} is ${actual[field]}, expected ${expected}`);
		}
	}
}

function downloadPackage({ name, version, dir }) {
	// npm is a command script on Windows, which only a shell starts. It runs in `dir`, so no argument is a path to quote.
	const npm = (...args) => execFileSync("npm", [...args, "--json"], { cwd: dir, encoding: "utf8", shell: process.platform === "win32" });
	const spec = `${name}@${version}`;
	const [packed] = parseNpmPackJson(npm("pack", spec, "--ignore-scripts", "--pack-destination", "."));
	return { tarball: join(dir, packed.filename), hasProvenance: npm("view", spec, "dist.attestations.provenance").trim() !== "" };
}

/**
 * Download every package of `published` into `dir` and check them against it. Returns each target's extracted package
 * directory. `fetchPackage({name, version, dir})` puts one package's tarball into `dir` and returns `{tarball, hasProvenance}`.
 */
export function verifyPublishedShells({ published, dir, fetchPackage = downloadPackage }) {
	return Object.fromEntries(
		targetsOf(published).map((target) => {
			const unpacked = join(dir, target);
			mkdirSync(unpacked, { recursive: true });
			const { tarball, hasProvenance } = fetchPackage({ name: shellPackageName(target), version: published.version, dir });
			if (!hasProvenance) throw new Error(`${target}: npm has no provenance for ${published.version}`);
			// Relative, because the tar of Git for Windows takes the C: of a path for a host name.
			execFileSync("tar", ["-xzf", relative(dir, tarball), "-C", target], { cwd: dir });
			const packageDir = join(unpacked, "package");
			assertShellDirectory({ dir: packageDir, target, commit: published.commit, files: published.artifacts[target].files });
			return [target, packageDir];
		}),
	);
}

function main() {
	const { published } = readShellPin();
	if (!published) {
		console.log("native/shell/pin.json publishes no shell yet: nothing to verify");
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "shell-artifact-verify-"));
	try {
		verifyPublishedShells({ published, dir });
		console.log(`npm serves the pinned bytes of ${published.version} (${published.commit}) for ${targetsOf(published).join(", ")}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

if (isMainScript(import.meta.url)) {
	try {
		main();
	} catch (error) {
		console.error(`::error::${error.message}`);
		process.exitCode = 1;
	}
}
