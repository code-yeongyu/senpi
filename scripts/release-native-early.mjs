#!/usr/bin/env node

// Trusted handoff for native addons built before the release tag exists. The handoff is a named
// artifact from the immutable source run. Its API digest and manifest are checked before reuse.

import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { coveredInputs, loadTargets, nativeInputDigest } from "./native-prebuild-key.mjs";
import { nativeDigests, requiredNativeFiles } from "./release-native.mjs";

export const HANDOFF_SCHEMA = 1;
const repoRoot = join(import.meta.dirname, "..");
const sha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const runId = value => /^[1-9]\d*$/.test(String(value ?? ""));

export const EARLY_WORKFLOW_PATH = ".github/workflows/release-native-early.yml";
export const EARLY_WORKFLOW_MAX_AGE_MS = 24 * 60 * 60_000;
export const HANDOFF_ARTIFACT_NAME = "native-handoff";

function repositoryName(value) {
	return typeof value === "string" ? value : value?.full_name;
}

function validHandoffArtifact(artifact, run) {
	const artifactRunId = artifact?.workflow_run_id ?? artifact?.workflow_run?.id;
	return artifact?.name === HANDOFF_ARTIFACT_NAME && artifactRunId != null &&
		String(artifactRunId) === String(run.id) && artifact.expired !== true &&
		/^sha256:[a-f0-9]{64}$/.test(String(artifact.digest ?? "")) && runId(artifact.id);
}

export function selectWorkflowRun(runs, { repository, sourceSha, artifactsByRunId = {}, now = Date.now(), maxAgeMs = EARLY_WORKFLOW_MAX_AGE_MS }) {
	const candidates = (Array.isArray(runs) ? runs : [])
		.filter(run => (run?.path === EARLY_WORKFLOW_PATH || run?.workflow_url?.endsWith(`/actions/workflows/${EARLY_WORKFLOW_PATH.split("/").pop()}`)) && run.event === "workflow_dispatch" &&
			run.head_branch === "main" && (run.display_title === `Release Native Early ${sourceSha}` || run.name === `Release Native Early ${sourceSha}`) &&
			repositoryName(run.repository) === repository &&
			repositoryName(run.head_repository) === repository)
		.sort((a, b) => Date.parse(b.created_at ?? 0) - Date.parse(a.created_at ?? 0));
	const states = candidates.map(run => {
		const run_id = String(run.id ?? "");
		const age = now - Date.parse(run.created_at ?? 0);
		if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) return { state: "too-old", status: run.status, run_id };
		if (!runId(run.id)) return { state: "absent" };
		if (run.status === "completed" && run.conclusion === "success") {
			const artifact = artifactsByRunId[run_id] ?? run.handoff_artifact;
			if (validHandoffArtifact(artifact, run)) return { state: "ready", run_id, artifact_id: String(artifact.id), artifact_digest: artifact.digest };
			return { state: "absent", run_id };
		}
		if (run.status === "queued" || run.status === "in_progress") return { state: "pending", status: run.status, run_id };
		return { state: "failed", run_id };
	});
	return states.find(result => result.state === "ready") ?? states[0] ?? { state: "absent" };
}

export function releaseParent(repo, commit) {
	const output = repo.git("show", "-s", "--format=%P", commit).trim();
	const parents = output ? output.split(/\s+/) : [];
	if (parents.length !== 1 || !sha(parents[0])) throw new Error(`release commit ${commit} must have one parent`);
	return parents[0];
}

export function assertNativeInputsUnchanged(repo, parent, tagCommit, targets = loadTargets(repo.root)) {
	if (!sha(parent) || !sha(tagCommit)) throw new Error("native input comparison needs full commit SHAs");
	const changed = new Set();
	for (const target of targets) {
		const diff = repo.git("diff", "--name-only", parent, tagCommit, "--", ...coveredInputs(target)).split("\n").filter(Boolean);
		for (const path of diff) changed.add(path);
	}
	if (changed.size) throw new Error(`release stamp changed native inputs: ${[...changed].join(", ")}`);
}

function expectedInputDigests(root) {
	return Object.fromEntries(loadTargets(root).map(target => [target.artifact, nativeInputDigest(root, target)]));
}

export function createManifest({ artifactRoot, sourceSha, sourceRunId, repository, root = repoRoot }) {
	if (!sha(sourceSha) || !runId(sourceRunId) || !repository) throw new Error("native handoff needs source SHA, run ID and repository");
	const checksums = nativeDigests(artifactRoot);
	return {
		schema: HANDOFF_SCHEMA,
		repository,
		run_id: String(sourceRunId),
		source_sha: sourceSha,
		input_digests: expectedInputDigests(root),
		native_sha256: checksums,
	};
}

export function validateManifest(manifest, { repository, sourceSha, expectedRunId, root = repoRoot }) {
	if (!manifest || manifest.schema !== HANDOFF_SCHEMA) throw new Error("native handoff schema mismatch");
	const expectedManifestKeys = ["input_digests", "native_sha256", "repository", "run_id", "schema", "source_sha"];
	if (JSON.stringify(Object.keys(manifest).sort()) !== JSON.stringify(expectedManifestKeys)) throw new Error("native handoff fields mismatch");
	if (manifest.repository !== repository || !runId(manifest.run_id) || manifest.source_sha !== sourceSha) throw new Error("native handoff source mismatch");
	if (expectedRunId !== undefined && String(manifest.run_id) !== String(expectedRunId)) throw new Error("native handoff run mismatch");
	const targets = loadTargets(root);
	const expectedTargets = targets.map(target => target.artifact).sort();
	const actualTargets = Object.keys(manifest.input_digests ?? {}).sort();
	if (JSON.stringify(actualTargets) !== JSON.stringify(expectedTargets)) throw new Error("native handoff target set mismatch");
	for (const target of targets) {
		const digest = manifest.input_digests[target.artifact];
		if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error(`invalid native input digest for ${target.artifact}`);
		if (digest !== nativeInputDigest(root, target)) throw new Error(`native input digest mismatch for ${target.artifact}`);
	}
	const expectedFiles = requiredNativeFiles(root).sort();
	const actualFiles = Object.keys(manifest.native_sha256 ?? {}).sort();
	if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) throw new Error("native handoff file set mismatch");
	for (const path of expectedFiles) if (!/^[a-f0-9]{64}$/.test(manifest.native_sha256[path])) throw new Error(`invalid native checksum for ${path}`);
	return manifest;
}

export function assertTagParent(repo, tagCommit, sourceSha) {
	const parent = releaseParent(repo, tagCommit);
	if (parent !== sourceSha) throw new Error(`tag parent ${parent} is not the pinned base ${sourceSha}`);
	assertNativeInputsUnchanged(repo, parent, tagCommit);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [command, file, ...args] = process.argv.slice(2);
	if (command === "manifest") {
		const [sourceSha, sourceRunId, repository, artifactRoot] = [file, ...args];
		console.log(JSON.stringify(createManifest({ sourceSha, sourceRunId, repository, artifactRoot })));
	} else if (command === "select-workflow-run") {
		const [runsFile, artifactsFile, repository, sourceSha] = [file, ...args];
		console.log(JSON.stringify(selectWorkflowRun(JSON.parse(readFileSync(runsFile, "utf8")), {
			repository,
			sourceSha,
			artifactsByRunId: JSON.parse(readFileSync(artifactsFile, "utf8")),
		})));
	} else if (command === "assert-parent") {
		const [tagCommit, sourceSha] = [file, ...args];
		const repo = { root: repoRoot, git: (...gitArgs) => execFileSync("git", gitArgs, { cwd: repoRoot, encoding: "utf8" }) };
		assertTagParent(repo, tagCommit, sourceSha);
		console.log(`tag ${tagCommit} has pinned native parent ${sourceSha}`);
	} else if (command === "validate-manifest") {
		const [manifestFile, repository, sourceSha, expectedRunId] = [file, ...args];
		console.log(JSON.stringify(validateManifest(JSON.parse(readFileSync(manifestFile, "utf8")), { repository, sourceSha, expectedRunId })));
	} else throw new Error("usage: release-native-early.mjs manifest|select-workflow-run|validate-manifest|assert-parent");
}
