// Release native files come from one hosted build of the tagged commit (senpi#10065).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTargets } from "./native-prebuild-key.mjs";

export function checkNativeSource({ BUILD_RUN_ID: id, GITHUB_REPOSITORY: repo, RELEASE_TAG: tag, TAG_COMMIT: sha }, getRun) {
	if (!/^[1-9]\d*$/.test(id) || !repo || !tag || !/^[a-f0-9]{40}$/.test(sha)) throw new Error("Expected a build run ID, repository, tag and commit");
	const run = getRun(`repos/${repo}/actions/runs/${id}`);
	// The dispatch runs alongside smoke and staging, so the source run may still be in progress.
	if (String(run.id) !== id || run.repository?.full_name !== repo || run.head_repository?.full_name !== repo ||
		run.path !== ".github/workflows/build-binaries.yml" || run.event !== "push" || run.head_branch !== tag || run.head_sha !== sha) {
		throw new Error(`Expected Build Binaries run ${id} for ${repo} ${tag} at ${sha}`);
	}
}

export function nativeDigests(root, manifest) {
	const required = requiredNativeFiles(join(import.meta.dirname, ".."));
	const files = new Set();
	for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
		if (entry.isDirectory()) continue;
		const path = relative(root, join(entry.parentPath, entry.name)).split(sep).join("/");
		if (!entry.isFile()) throw new Error(`Expected a regular file: ${path}`);
		if (path !== "manifest.txt") files.add(path);
	}
	const expected = manifest ? JSON.parse(manifest) : undefined;
	if (manifest && (!expected || typeof expected !== "object" || Array.isArray(expected) || Object.keys(expected).length !== required.length)) {
		throw new Error("Expected a SHA-256 for every native file");
	}
	const hashes = {};
	for (const path of required) {
		if (!files.delete(path)) throw new Error(`Missing native file: ${path}`);
		hashes[path] = createHash("sha256").update(readFileSync(join(root, path))).digest("hex");
		if (expected && expected[path] !== hashes[path]) throw new Error(`Native SHA-256 mismatch: ${path}`);
	}
	if (files.size) throw new Error(`Unexpected native file: ${[...files].join(", ")}`);
	return hashes;
}

export function requiredNativeFiles(repoRoot = join(import.meta.dirname, "..")) {
	const targets = loadTargets(repoRoot);
	return targets.flatMap(({ node_platform, node_arch }) => {
		const host = `${node_platform}-${node_arch}`;
		const files = ["pty", "grep"].map(addon => `native/prebuilds/${host}/senpi_${addon}.${host}.node`);
		if (node_platform === "win32") files.push(`native/socket-secret/prebuilds/${host}/senpi_socket_secret.${host}.node`);
		return files;
	});
}

export function nativeTargetDigests(root, targetArtifact, repoRoot = join(import.meta.dirname, "..")) {
	const target = loadTargets(repoRoot).find(row => row.artifact === targetArtifact);
	if (!target) throw new Error(`Unknown native target ${targetArtifact}`);
	const host = `${target.node_platform}-${target.node_arch}`;
	const names = [
		`native/prebuilds/${host}/senpi_pty.${host}.node`,
		`native/prebuilds/${host}/senpi_grep.${host}.node`,
	];
	if (target.node_platform === "win32") names.push(`native/socket-secret/prebuilds/${host}/senpi_socket_secret.${host}.node`);
	const hashes = {};
	for (const path of names) hashes[path] = createHash("sha256").update(readFileSync(join(root, path))).digest("hex");
	return hashes;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [command, root] = process.argv.slice(2);
	if (command === "source") {
		checkNativeSource(process.env, path => JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8" })));
	} else if (command === "record") {
		appendFileSync(process.env.GITHUB_OUTPUT, `sha256=${JSON.stringify(nativeDigests(root))}\n`);
	} else if (command === "verify") {
		if (process.env.NATIVE_SHA256 === undefined) throw new Error("NATIVE_SHA256 is required");
		const hashes = nativeDigests(root, process.env.NATIVE_SHA256);
		for (const [path, sha] of Object.entries(hashes)) console.log(`${sha}  ${path}`);
	} else throw new Error("Expected source, record or verify");
}
