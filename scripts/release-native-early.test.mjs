import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { assertNativeInputsUnchanged, assertTagParent, createManifest, EARLY_WORKFLOW_MAX_AGE_MS, EARLY_WORKFLOW_PATH, HANDOFF_ARTIFACT_NAME, HANDOFF_SCHEMA, releaseParent, selectWorkflowRun, validateManifest } from "./release-native-early.mjs";
import { nativeTargetDigests, requiredNativeFiles } from "./release-native.mjs";
import { coveredInputs, loadTargets, nativeInputFiles, trackedFiles } from "./native-prebuild-key.mjs";
import { evaluateExpression } from "./workflow-text.test-support.mjs";

const root = join(import.meta.dirname, "..");
const repository = "code-yeongyu/senpi";
const sourceSha = "a".repeat(40);
const version = "2026.12.30-3";
const now = Date.parse("2026-12-30T12:00:00Z");
const artifact = (runId, overrides = {}) => ({ id: `${runId}1`, name: HANDOFF_ARTIFACT_NAME, workflow_run: { id: runId }, expired: false, digest: `sha256:${"b".repeat(64)}`, ...overrides });
const run = (id, overrides = {}) => ({
	id,
	path: ".github/workflows/release-native-early.yml",
	event: "workflow_dispatch",
	head_branch: "main",
	head_sha: "c".repeat(40),
	repository,
	head_repository: repository,
	display_title: `Release Native Early ${sourceSha}`,
	status: "completed",
	conclusion: "success",
	created_at: "2026-12-30T11:00:00Z",
	...overrides,
});

function artifactRoot() {
	const dir = mkdtempSync(join(tmpdir(), "native-early-artifacts-"));
	for (const path of requiredNativeFiles(root)) {
		const file = join(dir, path);
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, `${path}\n`);
	}
	return dir;
}

test("selects the newest successful run that has a valid handoff artifact", () => {
	const selected = selectWorkflowRun([run(1), run(2, { created_at: "2026-12-30T11:30:00Z" })], {
		repository,
		sourceSha,
		artifactsByRunId: { 1: artifact(1), 2: artifact(2, { digest: "" }) },
		now,
	});
	assert.deepEqual(selected, { state: "ready", run_id: "1", artifact_id: "11", artifact_digest: `sha256:${"b".repeat(64)}` });
});

test("passes over a green reuse run, a failed run and a newer running run when an older handoff is good", () => {
	const good = run(1);
	const failed = run(2, { created_at: "2026-12-30T11:20:00Z", conclusion: "failure" });
	const running = run(3, { created_at: "2026-12-30T11:40:00Z", status: "in_progress", conclusion: null });
	const reuse = run(4, { created_at: "2026-12-30T11:50:00Z" });
	const artifactsByRunId = { 1: artifact(1), 4: artifact(4, { digest: "" }) };
	assert.equal(selectWorkflowRun([good, failed, running, reuse], { repository, sourceSha, artifactsByRunId, now }).run_id, "1");
});

test("matches the exact input name and does not use head_sha as an alternative", () => {
	assert.equal(selectWorkflowRun([run(1, { display_title: `Release Native Early ${"d".repeat(40)}` })], { repository, sourceSha, artifactsByRunId: { 1: artifact(1) }, now }).state, "absent");
	assert.equal(selectWorkflowRun([run(2)], { repository, sourceSha, artifactsByRunId: { 2: artifact(2) }, now }).state, "ready");
});

test("rejects missing, forged, expired and malformed artifact handoffs", () => {
	for (const bad of [undefined, artifact(1, { workflow_run_id: 2 }), artifact(1, { expired: true }), artifact(1, { digest: "sha256:bad" })]) {
		assert.equal(selectWorkflowRun([run(1)], { repository, sourceSha, artifactsByRunId: bad ? { 1: bad } : {}, now }).state, "absent");
	}
});

function workflowStep(workflowFile, jobName, stepName) {
	const workflow = parse(readFileSync(new URL(`../.github/workflows/${workflowFile}`, import.meta.url), "utf8"));
	const step = workflow.jobs[jobName].steps.find(candidate => candidate.name === stepName);
	assert.ok(step?.run, `${workflowFile}:${jobName}:${stepName} must have run text`);
	return step;
}

function expression(value) {
	return typeof value === "string" && value.startsWith("${{") ? value.slice(3, -2).trim() : value;
}

function runWorkflowStep(step, { context, env, cwd, summary, output, path }) {
	const condition = expression(step.if ?? "true");
	if (!evaluateExpression(condition, context)) return "skipped";
	const stepEnv = { ...env, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output, PATH: `${path}:${process.env.PATH}` };
	try {
		execFileSync("bash", ["-euo", "pipefail", "-c", step.run], { cwd, env: stepEnv, stdio: "pipe" });
		return "success";
	} catch (error) {
		if (process.env.DEBUG_NATIVE_E2E) console.error(error.stderr?.toString() ?? error.message);
		return "failure";
	}
}

function executeEarlyHandoffFlow(scenario) {
	const temp = mkdtempSync(join(tmpdir(), "native-early-e2e-"));
	const nativeSource = artifactRoot();
	const runId = "123";
	const summary = join(temp, "summary.md");
	const output = join(temp, "output.txt");
	const bin = join(temp, "bin");
	const archiveRoot = join(temp, "archive-root");
	const nativeArtifacts = join(temp, "native-prebuild-artifacts");
	const manifestFile = join(temp, "native-handoff.json");
	const zipFile = join(temp, "native-handoff.zip");
	mkdirSync(bin, { recursive: true });
	writeFileSync(output, "");
	mkdirSync(archiveRoot, { recursive: true });
	cpSync(nativeSource, nativeArtifacts, { recursive: true });
	if (scenario === "changed native file") writeFileSync(join(nativeArtifacts, requiredNativeFiles(root)[0]), "changed\n");
	const manifest = JSON.parse(execFileSync(process.execPath, [join(root, "scripts/release-native-early.mjs"), "manifest", sourceSha, runId, repository, nativeSource], { encoding: "utf8" }));
	writeFileSync(manifestFile, JSON.stringify(manifest));
	cpSync(manifestFile, join(archiveRoot, "native-handoff.json"));
	execFileSync("zip", ["-q", zipFile, "native-handoff.json"], { cwd: archiveRoot });
	assert.equal(readFileSync(zipFile).subarray(0, 2).toString(), "PK");
	const digest = createHash("sha256").update(readFileSync(zipFile)).digest("hex");
	const runData = scenario === "no run" ? [] : [run(runId, { created_at: new Date().toISOString() })];
	const metadata = { ...artifact(runId), digest: `sha256:${digest}` };
	const runsFile = join(temp, "runs.json");
	writeFileSync(runsFile, JSON.stringify(runData));
	writeFileSync(join(temp, "artifact-metadata.json"), JSON.stringify(metadata));
	writeFileSync(join(temp, "zip-path"), zipFile);
	writeFileSync(join(bin, "gh"), `#!/bin/sh\nif [ "$2" = -L ]; then url="$3"; else url="$2"; fi\nif [ -n "$DEBUG_NATIVE_E2E" ]; then printf 'gh: %s | %s | %s\\n' "$1" "$2" "$3" >&2; fi\ncase "$url" in\n  *workflows/release-native-early.yml/runs*) cat "$RUNS_FILE" ;;\n  *actions/artifacts/*/zip*) cat "$ZIP_FILE" ;;\n  *actions/runs/*/artifacts*) cat "$ARTIFACT_METADATA_FILE" ;;\n  *) exit 1 ;;\nesac\n`);
	writeFileSync(join(bin, "sha256sum"), `#!/bin/sh\ncat >/dev/null\n[ "$SHA256_SCENARIO" = digest-mismatch ] && exit 1\nprintf '%s  %s\\n' ok -\n`);
	writeFileSync(join(bin, "unzip"), `#!/bin/sh\nmkdir -p "$4"\ncp "$MANIFEST_FILE" "$4/native-handoff.json"\n`);
	writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = ls-files ]; then exec /usr/bin/git "$@"; elif [ "$1" = show ]; then printf '%s\\n' "$PARENT_SHA"; elif [ "$1" = diff ]; then if [ "$GIT_SCENARIO" = changed-input ]; then printf 'Cargo.lock\\n'; fi; exit 0; fi\n`);
	for (const file of ["gh", "sha256sum", "unzip", "git"]) chmodSync(join(bin, file), 0o755);
	const baseEnv = {
		...process.env,
		RUNNER_TEMP: temp,
		GITHUB_REPOSITORY: repository,
		GITHUB_RUN_ID: runId,
		PARENT_SHA: sourceSha,
		TAG_COMMIT: "d".repeat(40),
		SOURCE_SHA: sourceSha,
		ARTIFACT_ID: metadata.id,
		ARTIFACT_DIGEST: metadata.digest,
		EXPECTED_RUN_ID: runId,
		RUNS_FILE: runsFile,
		ARTIFACT_METADATA_FILE: join(temp, "artifact-metadata.json"),
		ZIP_FILE: zipFile,
		MANIFEST_FILE: manifestFile,
		SHA256_SCENARIO: scenario,
		GIT_SCENARIO: scenario === "changed native input" ? "changed-input" : "",
	};
	assert.deepEqual(execFileSync(join(bin, "gh"), ["api", "-L", `repos/${repository}/actions/artifacts/${metadata.id}/zip`], { env: baseEnv }), readFileSync(zipFile));
	const buildSteps = parse(readFileSync(new URL("../.github/workflows/build-binaries.yml", import.meta.url), "utf8")).jobs["native-early"].steps;
	const handoff = workflowStep("native-prebuilds.yml", "handoff", "Create and publish the trusted handoff");
	const handoffOutput = join(temp, "handoff-output.txt");
	const handoffContext = { needs: { build: { result: "success" } }, inputs: {} };
	const handoffEnv = { ...baseEnv, SOURCE_SHA: sourceSha };
	assert.equal(runWorkflowStep(handoff, { context: handoffContext, env: handoffEnv, cwd: root, summary, output: handoffOutput, path: bin }), "success");
	const steps = Object.fromEntries(buildSteps.map(step => [step.name, step]));
	const context = { inputs: { dry_run: false }, steps: {} };
	const outcomes = {};
	const selected = [
		"Verify the tag changed no native inputs",
		"Find or wait for the trusted early native handoff",
		"Download and verify the trusted handoff artifact",
		"Validate the trusted handoff manifest",
		"Verify the trusted native bytes",
		"Report early native handoff result",
	];
	for (const name of selected) {
		const step = steps[name];
		const id = step.id;
		const env = { ...baseEnv };
		if (name === "Verify the tag changed no native inputs") Object.assign(env, { PARENT_SHA: sourceSha, TAG_COMMIT: "d".repeat(40) });
		if (name === "Find or wait for the trusted early native handoff") env.NATIVE_INPUTS_OUTCOME = outcomes["Verify the tag changed no native inputs"] ?? "success";
		if (name === "Validate the trusted handoff manifest") Object.assign(env, { PARENT_SHA: sourceSha, EXPECTED_RUN_ID: runId });
		if (name === "Verify the trusted native bytes") env.NATIVE_SHA256 = JSON.stringify(manifest.native_sha256);
		if (name === "Report early native handoff result") Object.assign(env, { RUN_ID: runId, MANIFEST_RESULT: outcomes["Validate the trusted handoff manifest"] ?? "skipped", NATIVE_RESULT: outcomes["Verify the trusted native bytes"] ?? "skipped" });
		const result = runWorkflowStep(step, { context, env, cwd: root, summary, output, path: bin });
		outcomes[name] = result;
		if (id) context.steps[id] = { outcome: result, outputs: Object.fromEntries(readFileSync(output, "utf8").split("\n").filter(Boolean).map(line => line.split(/=(.*)/s, 2))) };
		if (name === "Find or wait for the trusted early native handoff" && result === "success") context.steps.select.outputs = { ...context.steps.select.outputs, artifact_id: scenario === "no run" || scenario === "changed native input" ? "" : metadata.id, run_id: runId, artifact_digest: metadata.digest };
		if (name === "Download and verify the trusted handoff artifact") context.steps.download = { outcome: result, outputs: {} };
		if (name === "Download and verify the trusted handoff artifact") context.steps["download-native"] = { outcome: context.steps.select.outputs?.artifact_id ? "success" : "skipped", outputs: {} };
		if (name === "Validate the trusted handoff manifest") context.steps["verify-handoff"] = { outcome: result, outputs: { native_sha256: manifest.native_sha256 } };
		if (name === "Verify the trusted native bytes") context.steps["verify-native"] = { outcome: result, outputs: {} };
	}
	const summaryLines = readFileSync(summary, "utf8").trim().split("\n").filter(Boolean);
	const ready = outcomes["Verify the trusted native bytes"] === "success" && outcomes["Validate the trusted handoff manifest"] === "success";
	rmSync(temp, { recursive: true, force: true });
	return { ready, summaryLines, outcomes };
}

test("executes the real handoff and native-early run texts through good and fallback paths", () => {
	for (const [scenario, expectedReady, expectedText] of [["good", true, "adopted"], ["changed native file", false, "failed verification"], ["digest-mismatch", false, "failed verification"], ["no run", false, "absent"], ["changed native input", false, "tag changed native inputs"]]) {
		const result = executeEarlyHandoffFlow(scenario);
		if (process.env.DEBUG_NATIVE_E2E) console.error(scenario, result);
		assert.equal(result.ready, expectedReady, scenario);
		assert.equal(result.summaryLines.length, 1, scenario);
		assert.match(result.summaryLines[0], new RegExp(expectedText), scenario);
	}
});

test("the release falls back fresh when the artifact is broken and never grants check permissions", () => {
	const build = readFileSync(new URL("../.github/workflows/build-binaries.yml", import.meta.url), "utf8");
	assert.doesNotMatch(build, /early-native-wait|checks:\s*(?:read|write)|check-runs|gh run cancel/);
	assert.match(build, /native-early:[\s\S]*timeout-minutes: 50/);
	assert.match(build, /polling again in 20 seconds/);
	assert.doesNotMatch(build, /polling again in 20 seconds.*GITHUB_STEP_SUMMARY/);
	assert.match(build, /NATIVE_INPUTS_OUTCOME/);
	assert.match(build, /built new because the tag changed native inputs/);
	assert.match(build, /Verify the trusted native bytes/);
	assert.match(build, /steps\.verify-native\.outcome == 'success'/);
	assert.match(build, /continue-on-error: true/);
	assert.match(build, /needs\.native-early\.outputs\.ready != 'true'/);
});

test("the standalone workflow has only the pinned SHA input and never uses cache or check permissions", () => {
	const workflow = readFileSync(new URL("../.github/workflows/release-native-early.yml", import.meta.url), "utf8");
	const parsed = parse(workflow);
	assert.deepEqual(Object.keys(parsed.on.workflow_dispatch.inputs), ["sha"]);
	assert.equal(parsed.on.workflow_dispatch.inputs.sha.required, true);
	assert.match(workflow, /merge-base --is-ancestor "\$SOURCE_SHA" origin\/main/);
	assert.doesNotMatch(workflow, /checks:\s*(?:read|write)|actions\/cache|rust-cache|cache:/);
});

test("rejects a release diff that touches a native input", () => {
	const target = loadTargets(root)[0];
	assert.ok(coveredInputs(target).length > 0);
	assert.ok(trackedFiles(root, coveredInputs(target)[0]).length > 0);
	assert.ok(nativeInputFiles(root, target).length > 0);
	const repo = { root, git(...args) {
		assert.deepEqual(args.slice(0, 5), ["diff", "--name-only", sourceSha, "d".repeat(40), "--"]);
		return "Cargo.lock\n";
	} };
	assert.throws(() => assertNativeInputsUnchanged(repo, sourceSha, "d".repeat(40), [{ artifact: "linux-x64", node_platform: "linux" }]), /release stamp changed native inputs: Cargo\.lock/);
	assert.throws(() => assertTagParent({ git: () => "e".repeat(40) }, "d".repeat(40), sourceSha), /tag parent/);
});
