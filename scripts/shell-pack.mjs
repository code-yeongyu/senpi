#!/usr/bin/env node

// Pack the two Windows shell packages from one shell-prebuild run's artifacts:
//   node scripts/shell-pack.mjs --artifacts <dir> --out <dir>
// <artifacts>/<target>/ holds a downloaded artifact. Every check runs before the first tarball is written. Prints one
// JSON line per arch; its `files` is that arch's `published.artifacts` entry in the promotion of native/shell/pin.json.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseNpmPackJson } from "./npm-pack-json.mjs";
import { assertShellDirectory, readShellManifest } from "./shell-artifact-verify.mjs";
import { isMainScript, readShellPin, SHELL_TARGETS, shellBuildTarget } from "./shell-pin.mjs";

const templates = fileURLToPath(new URL("../native/shell/packages/", import.meta.url));
const readTemplate = (target) => JSON.parse(readFileSync(join(templates, target, "package.json"), "utf8"));

function checkArtifact({ dir, target, pin }) {
	if (!existsSync(dir)) throw new Error(`${target}: no artifact at ${dir}; both arches form one release`);
	const manifest = readShellManifest(dir, target);
	if (manifest.target !== target) throw new Error(`${target}: the artifact was built for ${manifest.target}`);
	if (manifest.overlaySha256 !== pin.overlay.sha256) {
		throw new Error(`${target}: built with overlay ${manifest.overlaySha256}, the pin has ${pin.overlay.sha256}`);
	}
	assertShellDirectory({ dir, target, commit: shellBuildTarget(pin), files: manifest.files });
	const missing = readTemplate(target).files.find((file) => !existsSync(join(dir, file)));
	if (missing) throw new Error(`${target}: missing ${missing}`);
	return manifest.files;
}

function packTarget({ dir, target, version, out }) {
	const template = readTemplate(target);
	const staged = join(out, target);
	mkdirSync(staged, { recursive: true });
	for (const file of template.files) cpSync(join(dir, file), join(staged, file));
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
	const checked = SHELL_TARGETS.map((target) => {
		const dir = join(artifacts, target);
		return { target, dir, files: checkArtifact({ dir, target, pin }) };
	});
	mkdirSync(out, { recursive: true });
	return checked.map(({ target, dir, files }) => ({ arch: target, version, ...packTarget({ dir, target, version, out }), files }));
}

if (isMainScript(import.meta.url)) {
	const argv = process.argv.slice(2);
	const valueOf = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
	try {
		const artifacts = valueOf("--artifacts");
		const out = valueOf("--out");
		if (!artifacts || !out) throw new Error("usage: node scripts/shell-pack.mjs --artifacts <dir> --out <dir>");
		for (const row of packShells({ artifacts: resolve(artifacts), out: resolve(out), pin: readShellPin() })) console.log(JSON.stringify(row));
	} catch (error) {
		console.error(`::error::${error.message}`);
		process.exitCode = 1;
	}
}
