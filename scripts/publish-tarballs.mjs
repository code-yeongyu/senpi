#!/usr/bin/env node

// senpi#7894: the npm half of a publish-only release, run by publish-npm.yml's `release` job, the only job that holds
// npm's OIDC grant. It installs, builds and checks nothing: the `pack` job built and validated every package on
// InstaBox with `node scripts/publish.mjs --pack-dir=<dir>`, which wrote the tarballs and a manifest (publish order,
// sha256 of each tarball). This script refuses a manifest whose sha256 is not the one the pack job reported, a tarball
// whose sha256 is not the manifest's, and a version that is not the dispatched one; then it publishes each tarball
// that npm does not have yet, in the manifest's order, with provenance. Imports node built-ins and four small scripts
// only, so the job needs a sparse checkout of them and no install.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertRegistryPackagesKnown, queryNpmRegistry, queryWithRetry } from "./npm-registry.mjs";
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
	for (const pkg of manifest.packages) {
		if (pkg.version !== version) throw new Error(`${pkg.name} is ${pkg.version}, not the lockstep version ${version}`);
		if (basename(pkg.tarball) !== pkg.tarball) throw new Error(`${pkg.name}: tarball ${pkg.tarball} is not a plain file name`);
		if (!SHA256.test(pkg.sha256 ?? "")) throw new Error(`${pkg.name}: manifest has no sha256`);
		const tarballSha = sha256Of(join(dir, pkg.tarball));
		if (tarballSha !== pkg.sha256) throw new Error(`${pkg.tarball} sha256 is ${tarballSha}, the manifest says ${pkg.sha256}`);
	}
	return manifest.packages;
}

/**
 * Publish the verified tarballs. `npm(args)` runs npm and throws on a non-zero exit (its message carries npm's output);
 * `view(spec)` returns the published version of `spec`, or null when npm has none.
 */
export function publishTarballs({ dir, version, manifestSha256, dryRun, env, npm, view, log = console.log }) {
	const packages = readVerifiedManifest({ dir, version, manifestSha256 });
	assertLiveRunOnMain({ dryRun, env, what: "npm publish", ref: `refs/tags/v${version}` });
	assertRegistryPackagesKnown(packages.map(({ name }) => name), (name) => queryWithRetry(() => view(name)));
	const args = dryRun
		? ["publish", "--dry-run", "--access", "public", "--tag", "latest", "--ignore-scripts"]
		: buildPublishArgs({ githubActions: env.GITHUB_ACTIONS === "true" });
	const outcomes = [];
	for (const pkg of packages) {
		const spec = `${pkg.name}@${pkg.version}`;
		if (view(spec) !== null) {
			log(`Skipping ${spec}: already published`);
			outcomes.push([spec, "already-published"]);
			continue;
		}
		const outcome = publishPackage(pkg, () => npm([...args, join(dir, pkg.tarball)]), (candidate) =>
			queryWithRetry(() => {
				// After a duplicate-version conflict, a 404 may still be registry propagation lag.
				const published = view(candidate);
				if (published === null) throw new Error(`${candidate} is not yet visible on npm`);
				return published;
			}));
		log(`${dryRun ? "Dry-run published" : outcome === "published" ? "Published" : "Skipped (a concurrent run published it)"} ${spec} from ${pkg.tarball} (sha256 ${pkg.sha256})`);
		outcomes.push([spec, dryRun ? "dry-run" : outcome]);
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

function viewCli(spec) {
	const result = queryNpmRegistry(spec, "version");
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
	const dryRun = argv.includes("--dry-run");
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
