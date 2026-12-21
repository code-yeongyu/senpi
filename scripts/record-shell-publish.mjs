#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const files = ["bash.exe", "sh.exe", "tools/timeout.exe", "manifest.json", "LICENSE", "THIRD-PARTY-NOTICES.txt"];
const arches = ["win32-x64", "win32-arm64"];
const root = resolve(new URL("..", import.meta.url).pathname);
function arg(name) { const i = process.argv.indexOf(`--${name}`); if (i < 0 || !process.argv[i + 1]) throw new Error(`missing --${name}`); return process.argv[i + 1]; }
function digest(path) { const bytes = readFileSync(path); return { sha256: createHash("sha256").update(bytes).digest("hex"), size: statSync(path).size }; }
const artifactRoot = resolve(arg("artifact-root"));
const commit = arg("commit");
const tag = arg("tag");
const version = arg("version");
const pinPath = join(root, "native/shell/pin.json");
const pin = JSON.parse(readFileSync(pinPath, "utf8"));
const artifacts = {};
for (const target of arches) {
	const dir = join(artifactRoot, target);
	const manifestPath = join(dir, "manifest.json");
	if (!existsSync(manifestPath)) throw new Error(`${target}: missing manifest.json`);
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	if (manifest.target !== target || manifest.upstream?.commit !== commit) throw new Error(`${target}: manifest does not match ${commit}`);
	const out = {};
	for (const file of files) {
		const path = join(dir, file);
		if (!existsSync(path)) throw new Error(`${target}: missing ${file}`);
		const actual = digest(path);
		if (file !== "manifest.json" && (manifest.files?.[file]?.sha256 !== actual.sha256 || manifest.files?.[file]?.size !== actual.size)) throw new Error(`${target}: ${file} does not match its manifest`);
		out[file] = actual;
	}
	artifacts[target] = { files: out };
}
pin.published = { commit, tag, version, artifacts };
pin.candidate = null;
writeFileSync(pinPath, `${JSON.stringify(pin, null, "\t")}\n`);
const generated = join(root, "packages/coding-agent/src/utils/bundled-shell-pin.generated.ts");
writeFileSync(generated, `export const BUNDLED_SHELL_PIN = ${JSON.stringify(pin.published)};\n`);
console.log(JSON.stringify(pin.published, null, 2));
