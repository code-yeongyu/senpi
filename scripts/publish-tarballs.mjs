#!/usr/bin/env node

// The hosted publisher checks the entire lockstep set before the first upload. It uses
// built-ins and the scripts in its sparse checkout, with no install or build.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { registryPackageNames } from "./registry-packages.mjs";
import { assertRegistryPackagesKnown, queryNpmRegistry } from "./npm-registry.mjs";
import { buildPublishArgs, publishPackage } from "./publish-command.mjs";
import { assertLiveRunOnMain } from "./release-ref-guard.mjs";

const SHA256 = /^[0-9a-f]{64}$/;
const sha256Of = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Read and check the pack job's manifest; returns its packages in publish order. */
function readVerifiedManifest({ dir, version, manifestSha256 }) {
	if (!SHA256.test(manifestSha256 ?? "")) throw new Error(`expected the pack job's manifest sha256, got '${manifestSha256}'`);
	const manifestPath = join(dir, "manifest.json");
	const actual = sha256Of(manifestPath);
	if (actual !== manifestSha256) throw new Error(`manifest.json sha256 is ${actual}, the pack job reported ${manifestSha256}`);
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	if (manifest.version !== version) throw new Error(`the tarballs are version ${manifest.version}, this run publishes ${version}`);
	if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) throw new Error("manifest.json lists no packages");
	const expected = new Set(registryPackageNames.values());
	const files = new Set(readdirSync(dir).filter(file => file.endsWith(".tgz")));
	for (const pkg of manifest.packages) {
		if (!expected.delete(pkg.name)) throw new Error(`Unexpected or duplicate package: ${pkg.name}`);
		if (pkg.version !== version) throw new Error(`${pkg.name} is ${pkg.version}, not the lockstep version ${version}`);
		if (basename(pkg.tarball) !== pkg.tarball) throw new Error(`${pkg.name}: tarball ${pkg.tarball} is not a plain file name`);
		if (!SHA256.test(pkg.sha256 ?? "")) throw new Error(`${pkg.name}: manifest has no sha256`);
		if (!files.delete(pkg.tarball)) throw new Error(`Missing or duplicate tarball: ${pkg.tarball}`);
		const path = join(dir, pkg.tarball);
		const bytes = readFileSync(path);
		const tarballSha = createHash("sha256").update(bytes).digest("hex");
		if (tarballSha !== pkg.sha256) throw new Error(`${pkg.tarball} sha256 is ${tarballSha}, the manifest says ${pkg.sha256}`);
		const packed = JSON.parse(execFileSync("tar", ["-xOzf", path, "package/package.json"], { encoding: "utf8" }));
		if (packed.name !== pkg.name) throw new Error(`${pkg.tarball}: expected name ${pkg.name}, got ${packed.name}`);
		if (packed.version !== version) throw new Error(`${pkg.tarball}: expected version ${version}, got ${packed.version}`);
		const config = packed.publishConfig;
		if (config !== undefined && (!config || typeof config !== "object" || Array.isArray(config) || Object.keys(config).some(key => key !== "access"))) {
			throw new Error(`${pkg.name}: only access is allowed in publishConfig`);
		}
		pkg.integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
	}
	if (expected.size) throw new Error(`Missing packages: ${[...expected].join(", ")}`);
	if (files.size) throw new Error(`Unexpected tarballs: ${[...files].join(", ")}`);
	return manifest.packages;
}

/**
 * Publish the verified tarballs. `npm(args)` runs npm and throws on a non-zero exit (its message carries npm's output);
 * `view(spec, field)` returns the requested field (default version), or null when npm has none.
 */
export function publishTarballs({ dir, version, manifestSha256, dryRun, env, npm, view, log = console.log }) {
	const packages = readVerifiedManifest({ dir, version, manifestSha256 });
	assertLiveRunOnMain({ dryRun, env, what: "npm publish", ref: `refs/tags/v${version}` });
	assertRegistryPackagesKnown(packages.map(pkg => pkg.name), name => view(name, "name"));
	const args = dryRun
		? ["publish", "--dry-run", "--access", "public", "--tag", "latest", "--ignore-scripts"]
		: buildPublishArgs({ githubActions: env.GITHUB_ACTIONS === "true" });
	const outcomes = [];
	for (const pkg of packages) {
		const spec = `${pkg.name}@${pkg.version}`;
		const current = view(spec);
		if (current !== null) {
			if (current !== version) throw new Error(`Expected ${spec}, registry returned ${current}`);
			log(`Skipping ${spec}: already published`);
			outcomes.push([spec, "already-published"]);
			continue;
		}
		// Confirm a duplicate once. Only the separate wait job polls for propagation.
		const outcome = publishPackage(pkg, () => npm([...args, join(dir, pkg.tarball)]), view);
		log(`${dryRun ? "Dry-run published" : outcome === "published" ? "Published" : "Skipped (a concurrent run published it)"} ${spec} from ${pkg.tarball} (sha256 ${pkg.sha256})`);
		outcomes.push([spec, dryRun ? "dry-run" : outcome]);
	}
	if (!dryRun && env.GITHUB_OUTPUT) {
		const integrities = Object.fromEntries(packages.map(pkg => [pkg.name, pkg.integrity]));
		appendFileSync(env.GITHUB_OUTPUT, `integrities=${JSON.stringify(integrities)}\n`);
	}
	return outcomes;
}

function npmCli(args) {
	console.log(`$ npm ${args.join(" ")}`);
	const result = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", args, { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
	if (result.stdout) process.stdout.write(result.stdout);
	if (result.stderr) process.stderr.write(result.stderr);
	if (result.status !== 0) {
		const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
		throw new Error(`Command failed: npm ${args.join(" ")}\n${output}`);
	}
}

function viewCli(spec, field = "version") {
	const result = queryNpmRegistry(spec, field);
	return result === null ? null : JSON.parse(result);
}

function main(argv) {
	const value = (flag) => {
		const index = argv.indexOf(flag);
		return index === -1 ? undefined : argv[index + 1];
	};
	const dir = value("--dir");
	const version = value("--version");
	const manifestSha256 = value("--manifest-sha256");
	const dryRun = argv.includes("--dry-run") || process.env.npm_config_dry_run === "true";
	if (!dir || !version || !manifestSha256) {
		console.error("Usage: node scripts/publish-tarballs.mjs --dir <dir> --version <version> --manifest-sha256 <sha256> [--dry-run]");
		process.exit(1);
	}
	publishTarballs({ dir, version, manifestSha256, dryRun, env: process.env, npm: npmCli, view: viewCli });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	try {
		main(process.argv.slice(2));
	} catch (error) {
		console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
}
