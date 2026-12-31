#!/usr/bin/env node

// Pack the shell packages of the candidate from one shell-prebuild run's artifacts:
//   node scripts/shell-pack.mjs --artifacts <dir> --out <dir>
// <artifacts>/<target>/ holds a downloaded artifact. Every check runs before the first tarball is written. Prints one
// JSON line per arch; its `files` is that arch's `published.artifacts` entry in the promotion of native/shell/pin.json.
//
//   node scripts/shell-pack.mjs --restamp <tarball> --version <x.y.z>
// writes the same files under another version beside <tarball>, for the upgrade rows of shell-install-matrix.mjs. No
// workflow run tested that version, so it takes no other flag and refuses to run where a publish credential is present.

import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseNpmPackJson } from "./npm-pack-json.mjs";
import { assertShellDirectory, readShellManifest } from "./shell-artifact-verify.mjs";
import { isMainScript, readShellPin, shellBuildTarget, shellExecutables, targetsOf } from "./shell-pin.mjs";

const templates = fileURLToPath(new URL("../native/shell/packages/", import.meta.url));
const PUBLISH_CREDENTIAL = /^(NPM_TOKEN|NODE_AUTH_TOKEN|ACTIONS_ID_TOKEN_REQUEST_TOKEN|npm_config_.*_auth(token)?)$/i;

/** The package.json a target is published with, at version 0.0.0; its `files` is everything the package holds. */
export const readShellTemplate = (target) => JSON.parse(readFileSync(join(templates, target, "package.json"), "utf8"));

function checkArtifact({ dir, target, pin }) {
	if (!existsSync(dir)) throw new Error(`${target}: no artifact at ${dir}; all targets form one release`);
	const manifest = readShellManifest(dir, target);
	if (manifest.target !== target) throw new Error(`${target}: the artifact was built for ${manifest.target}`);
	if (manifest.overlaySha256 !== pin.overlay.sha256) {
		throw new Error(`${target}: built with overlay ${manifest.overlaySha256}, the pin has ${pin.overlay.sha256}`);
	}
	assertShellDirectory({ dir, target, commit: shellBuildTarget(pin), files: manifest.files });
	const missing = readShellTemplate(target).files.find((file) => !existsSync(join(dir, file)));
	if (missing) throw new Error(`${target}: missing ${missing}`);
	return manifest.files;
}

function packTarget({ dir, target, version, out }) {
	const template = readShellTemplate(target);
	const staged = join(out, target);
	mkdirSync(staged, { recursive: true });
	for (const file of template.files) cpSync(join(dir, file), join(staged, file));
	// A workflow artifact keeps no permissions, and npm packs the ones it finds.
	for (const file of shellExecutables(target)) chmodSync(join(staged, file), 0o755);
	writeFileSync(join(staged, "package.json"), `${JSON.stringify({ ...template, version }, null, "\t")}\n`);
	const output = execFileSync("npm", ["pack", staged, "--json", "--ignore-scripts", "--pack-destination", out], { encoding: "utf8" });
	const [packed] = parseNpmPackJson(output);
	const contents = packed.files.map(({ path }) => path).sort();
	const expected = [...template.files, "package.json"].sort();
	if (contents.join() !== expected.join()) throw new Error(`${target}: npm packed ${contents.join(", ")}, expected ${expected.join(", ")}`);
	return { name: template.name, tarball: join(out, packed.filename), integrity: packed.integrity };
}

export function packShells({ artifacts, out, pin }) {
	if (!pin.candidate) throw new Error("native/shell/pin.json has no candidate to pack");
	const { version } = pin.candidate;
	const checked = targetsOf(pin.candidate).map((target) => {
		const dir = join(artifacts, target);
		return { target, dir, files: checkArtifact({ dir, target, pin }) };
	});
	mkdirSync(out, { recursive: true });
	return checked.map(({ target, dir, files }) => ({ arch: target, version, ...packTarget({ dir, target, version, out }), files }));
}

/** Repack `tarball` as `version` and return the new tarball. It uses tar alone, because npm is no executable on Windows. */
export function restampShell({ tarball, version, env = process.env }) {
	const credential = Object.keys(env).find((name) => PUBLISH_CREDENTIAL.test(name) && env[name]);
	if (credential) throw new Error(`refusing to restamp while ${credential} is set: a restamped version must never be published`);
	if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`version ${version} is not x.y.z`);
	const dir = mkdtempSync(join(tmpdir(), "shell-restamp-"));
	try {
		execFileSync("tar", ["-xzf", basename(tarball), "-C", dir], { cwd: dirname(tarball) });
		const path = join(dir, "package/package.json");
		const manifest = JSON.parse(readFileSync(path, "utf8"));
		if (manifest.version === version) throw new Error(`${tarball} already is version ${version}`);
		writeFileSync(path, `${JSON.stringify({ ...manifest, version }, null, "\t")}\n`);
		const restamped = `${manifest.name.split("/").at(-1)}-${version}-restamped.tgz`;
		execFileSync("tar", ["-czf", restamped, "-C", dir, "package"], { cwd: dirname(tarball) });
		return join(dirname(tarball), restamped);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

if (isMainScript(import.meta.url)) {
	const argv = process.argv.slice(2);
	const valueOf = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
	const [artifacts, out, tarball, version] = ["--artifacts", "--out", "--restamp", "--version"].map(valueOf);
	try {
		if (tarball && version && argv.length === 4) {
			console.log(restampShell({ tarball: resolve(tarball), version }));
		} else if (artifacts && out && argv.length === 4) {
			for (const row of packShells({ artifacts: resolve(artifacts), out: resolve(out), pin: readShellPin() })) console.log(JSON.stringify(row));
		} else {
			throw new Error("usage: node scripts/shell-pack.mjs --artifacts <dir> --out <dir> | --restamp <tarball> --version <x.y.z>");
		}
	} catch (error) {
		console.error(`::error::${error.message}`);
		process.exitCode = 1;
	}
}
