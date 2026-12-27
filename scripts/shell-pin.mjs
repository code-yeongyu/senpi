#!/usr/bin/env node

// The pin of the bundled Windows shell (native/shell/pin.json): `candidate` is what shell-prebuild.yml builds,
// `published` is what senpi ships. Imports node built-ins only, because the Windows build runs it before any install.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const SENPI_MANIFEST = join(root, "packages/coding-agent/package.json");
const GENERATED_CONSTANT = join(root, "packages/coding-agent/src/utils/bundled-shell-pin.generated.ts");
const COMMIT = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const VERSION = /^\d+\.\d+\.\d+$/;

export const SHELL_TARGETS = ["win32-x64", "win32-arm64"];
export const SHELL_EXECUTABLES = ["bash.exe", "sh.exe", "tools/timeout.exe"];

export const shellPackageName = (target) => `@code-yeongyu/senpi-shell-${target}`;
export const readShellPin = () => JSON.parse(readFileSync(join(root, "native/shell/pin.json"), "utf8"));
export const shellBuildTarget = (pin) => pin.candidate?.commit ?? pin.published?.commit;

/** True when `moduleUrl` is the script node was started with, also through a symlinked directory. */
export const isMainScript = (moduleUrl) => Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(moduleUrl);

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const describeFile = (path) => ({ sha256: sha256(readFileSync(path)), size: statSync(path).size });

const sameNames = (record, names) => Object.keys(record ?? {}).sort().join() === [...names].sort().join();
const constantSource = (pin) => `export const BUNDLED_SHELL_PIN = ${JSON.stringify(pin.published ?? null)};\n`;

function filesBelow(dir) {
	return readdirSync(dir).sort().flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? filesBelow(path) : [path];
	});
}

function overlayDigest(pin) {
	const rows = filesBelow(join(root, pin.overlay.dir)).map(
		(path) => `${relative(root, path).replaceAll("\\", "/")}\t${describeFile(path).sha256}\n`,
	);
	return sha256(rows.join(""));
}

function compareVersions(left, right) {
	const a = left.split(".").map(Number);
	const b = right.split(".").map(Number);
	return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function checkArtifacts(artifacts) {
	if (!sameNames(artifacts, SHELL_TARGETS)) throw new Error("published.artifacts arches invalid");
	for (const target of SHELL_TARGETS) {
		const files = artifacts[target]?.files;
		if (!sameNames(files, SHELL_EXECUTABLES)) throw new Error(`published.artifacts.${target}.files invalid`);
		for (const file of SHELL_EXECUTABLES) {
			const meta = files[file];
			if (!SHA256.test(meta?.sha256 ?? "") || !Number.isInteger(meta.size) || meta.size < 0) {
				throw new Error(`published.artifacts.${target}.files.${file} metadata invalid`);
			}
		}
	}
}

function checkPin(pin) {
	if (!pin.upstream?.repo) throw new Error("upstream.repo missing");
	for (const name of ["candidate", "published"]) {
		const record = pin[name];
		if (!record) continue;
		if (!COMMIT.test(record.commit)) throw new Error(`${name}.commit invalid`);
		if (!VERSION.test(record.version ?? "")) throw new Error(`${name}.version invalid`);
	}
	if (pin.overlay.sha256 !== overlayDigest(pin)) throw new Error("overlay.sha256 mismatch");
	if (!pin.candidate && !pin.published) throw new Error("candidate or published required");
	if (pin.published) checkArtifacts(pin.published.artifacts);
	if (pin.candidate && pin.published && compareVersions(pin.candidate.version, pin.published.version) <= 0) {
		throw new Error("candidate.version must exceed published.version");
	}
	if (readFileSync(GENERATED_CONSTANT, "utf8") !== constantSource(pin)) {
		throw new Error("generated constant differs from published");
	}
	assertShellDependencies(JSON.parse(readFileSync(SENPI_MANIFEST, "utf8")), pin.published, "packages/coding-agent/package.json");
}

/** The optional dependencies senpi declares for `published`: both packages at its version, or none before the first one. */
export const shellDependencies = (published) =>
	Object.fromEntries(published ? SHELL_TARGETS.map((target) => [shellPackageName(target), published.version]) : []);

/** Refuse a senpi manifest (named `where`) that installs any other shell than `published`, or requires one on every system. */
export function assertShellDependencies(manifest, published, where) {
	const wanted = shellDependencies(published);
	for (const name of SHELL_TARGETS.map(shellPackageName)) {
		if (manifest.dependencies?.[name] !== undefined) throw new Error(`${where}: ${name} must be an optional dependency`);
		const declared = manifest.optionalDependencies?.[name];
		if (declared !== wanted[name]) {
			throw new Error(`${where}: optional dependency ${name} is ${declared ?? "absent"}, native/shell/pin.json publishes ${wanted[name] ?? "none"}`);
		}
	}
}

function printField(pin, field) {
	const value = field.split(".").reduce((record, key) => record?.[key], pin);
	if (value === undefined) throw new Error(`unknown field ${field}`);
	console.log(typeof value === "string" ? value : JSON.stringify(value));
}

function assertCheckout(pin, dir) {
	const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const wanted = shellBuildTarget(pin);
	if (head !== wanted) throw new Error(`checkout ${head} does not match ${wanted}`);
}

function writeManifest(pin, dir, target) {
	if (!SHELL_TARGETS.includes(target)) throw new Error("invalid target");
	const missing = SHELL_EXECUTABLES.find((file) => !existsSync(join(dir, file)));
	if (missing) throw new Error(`missing ${missing}`);
	const manifest = {
		name: "senpi-bash",
		target,
		upstream: { repo: pin.upstream.repo, commit: shellBuildTarget(pin) },
		overlaySha256: pin.overlay.sha256,
		files: Object.fromEntries(SHELL_EXECUTABLES.map((file) => [file, describeFile(join(dir, file))])),
	};
	writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

function main(argv) {
	const [command, operand] = argv;
	const valueOf = (flag) => argv[argv.indexOf(flag) + 1];
	const pin = readShellPin();
	switch (command) {
		case "--check":
			return checkPin(pin);
		case "--print":
			return printField(pin, operand);
		case "--build-target":
			return console.log(shellBuildTarget(pin));
		case "--assert-checkout":
			return assertCheckout(pin, operand);
		case "--write-manifest":
			return writeManifest(pin, valueOf("--dir"), valueOf("--target"));
		case "--write-constant":
			return writeFileSync(GENERATED_CONSTANT, constantSource(pin));
		default:
			throw new Error("usage");
	}
}

if (isMainScript(import.meta.url)) {
	try {
		main(process.argv.slice(2));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
