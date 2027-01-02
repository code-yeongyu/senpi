#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { evaluateExpression, isTruthy, workflowJob } from "./workflow-text.test-support.mjs";

const nativePrebuildWorkflow = readFileSync(new URL("../.github/workflows/native-prebuilds.yml", import.meta.url), "utf8");
const workflow = readFileSync(new URL("../.github/workflows/publish-npm.yml", import.meta.url), "utf8");
const codingAgentPackage = JSON.parse(
	readFileSync(new URL("../packages/coding-agent/package.json", import.meta.url), "utf8"),
);

describe("publish-only workflow", () => {
	it("installs release dependencies without native lifecycle scripts", () => {
		const installStep = workflow.match(/- name: Install dependencies[\s\S]*?(?=\n      - name: Build all workspaces)/)?.[0];
		assert.ok(installStep, "expected dependency install step");
		assert.match(installStep, /npm ci --ignore-scripts --no-audit --no-fund/);
		assert.equal(parse(workflow).jobs.pack.steps.find(step => step.name === "Setup Bun").with["no-cache"], true);
	});

	it("calls native prebuilds and stages their consumer-ready artifacts before building", () => {
		assert.match(nativePrebuildWorkflow, /workflow_call:/);
		// Both cache hits and fresh builds use the reusable workflow's readiness output.
		assert.ok(parse(nativePrebuildWorkflow).on.workflow_call.outputs.ready.value);
		assert.doesNotMatch(workflow, /needs\.native-prebuilds\.result/);
		assert.match(
			nativePrebuildWorkflow,
			/path: \$\{\{ runner\.temp \}\}\/native-prebuild-artifact\s*$/m,
		);
		const native = parse(workflow).jobs["native-prebuilds"];
		assert.equal(native.uses, "./.github/workflows/native-prebuilds.yml");
		assert.equal(native.needs, undefined, "start native work alongside pool selection");
		// The ready output, including the cache-hit case, gates the hosted publisher.
		assert.match(workflowJob(workflow, "release"), /always\(\) && inputs\.publish-only == true && \(needs\.native-prebuilds\.outputs\.ready == 'true' \|\| inputs\.native_sha256 != ''\)/);
		const nativeDownload = workflow.match(/- name: Download native prebuilds[\s\S]*?(?=\n      - name: Build all workspaces)/)?.[0];
		assert.ok(nativeDownload, "expected native prebuild download before workspace builds");
		assert.match(nativeDownload, /if: inputs\.publish-only == true/);
		assert.match(nativeDownload, /pattern: native-prebuild-\*/);
		assert.match(nativeDownload, /path: packages\/pty/);
		assert.match(nativeDownload, /merge-multiple: true/);
	});

	it("stages every target's PTY prebuild from the artifact tree into the pty package", () => {
		// Given: the producer's upload root and the consumer's download destination.
		const nativeDownload = workflow.match(/- name: Download native prebuilds[\s\S]*?(?=\n      - name: Build all workspaces)/)?.[0];
		assert.ok(nativeDownload, "expected native prebuild download before workspace builds");
		assert.match(nativePrebuildWorkflow, /prebuild_dir="\$\{artifact_dir\}\/native\/prebuilds\/\$\{host\}"/);
		// The stage step copies the explicitly selected PTY addon into the loader layout;
		// index-based copies would mislabel the sorted-first grep addon as PTY.
		assert.match(nativePrebuildWorkflow, /cp "\$\{pty_file\}" "\$\{prebuild_dir\}\/senpi_pty\.\$\{host\}\.node"/);
		assert.doesNotMatch(nativePrebuildWorkflow, /node_files\[0\]/);
		// The grep addon lands beside it under the name the grep loader probes (senpi#3513).
		assert.match(nativePrebuildWorkflow, /cp "\$\{grep_file\}" "\$\{prebuild_dir\}\/senpi_grep\.\$\{host\}\.node"/);
		// The download goes to an untracked scratch root, never straight into the package.
		assert.match(nativeDownload, /path: packages\/pty\/\.native-prebuild-artifacts/);
		assert.match(nativeDownload, /merge-multiple: true/);

		// When: the staging step copies each target's PTY addon into the loader tree.
		const stagingStep = workflow.match(/- name: Stage PTY prebuilds into the pty package[\s\S]*?(?=\n      - name: Build all workspaces)/)?.[0];
		assert.ok(stagingStep, "expected the PTY prebuild staging step before workspace builds");
		assert.match(stagingStep, /if: inputs\.publish-only == true/);
		// The same script stages the standalone archives in build-binaries.sh (senpi#7902).
		assert.match(stagingStep, /node scripts\/copy-native-pty-prebuilds\.mjs --artifacts packages\/pty\/\.native-prebuild-artifacts --dest packages\/pty\n/);
		// The producer and consumer blocks are executed with distinct addon bytes in
		// native-prebuild-staging.test.mjs; this test only pins the workflow wiring.
	});

	it("reuses the release validation instead of rerunning the full suite", () => {
		// senpi#7894: the pack job validates and packs; the release job only publishes the verified tarballs.
		const publishStep = workflowJob(workflow, "pack").match(/- name: Pack prepared version[\s\S]*?(?=\n      - name: )/)?.[0];
		assert.ok(publishStep, "expected the pack step");
		assert.match(publishStep, /node scripts\/publish\.mjs --pack-dir=/);
		// Every non-best-effort PTY target is required; win32-arm64 stays best-effort for the PTY (pipe fallback).
		assert.match(publishStep, /--require-native-prebuilds=darwin-arm64,darwin-x64,linux-x64,linux-arm64,win32-x64(?=\s)/);
		assert.doesNotMatch(publishStep, /--require-native-prebuilds=[^\s]*win32-arm64/);
		// The socket-secret bridge has no fallback (sisyphuslabs/omo-desktop-app#4199): both Windows targets are required.
		assert.match(publishStep, /--require-socket-secret-bridge=win32-x64,win32-arm64/);
		assert.doesNotMatch(publishStep, /npm run check|npm test/);
		const releaseStep = workflowJob(workflow, "release").match(/- name: Publish prepared version[\s\S]*?(?=\n      - name: )/)?.[0];
		assert.match(releaseStep, /MANIFEST_SHA256: \$\{\{ needs\.pack\.outputs\.manifest_sha256 \}\}/);
		assert.match(releaseStep, /node scripts\/publish-tarballs\.mjs "\$\{ARGS\[@\]\}"/);
	});

	it("resets only tracked files, so the reset step cannot fail on a removed or untracked path", () => {
		const resetStep = workflow.match(/- name: Reset auto-generated and npm-install drift files[\s\S]*?run: git checkout -- ([^\n]+)/);
		assert.ok(resetStep, "expected the reset step");
		const paths = resetStep[1].trim().split(/\s+/).filter(Boolean);
		assert.ok(paths.length > 0, "expected reset paths");
		const repoRoot = fileURLToPath(new URL("..", import.meta.url));
		for (const path of paths) {
			const tracked = spawnSync("git", ["ls-files", "--error-unmatch", "--", path], { cwd: repoRoot });
			assert.equal(tracked.status, 0, `reset path ${path} is not a tracked file`);
		}
	});

	it("releases the dispatched sha when one is given, through release.mjs --sha", () => {
		assert.match(workflow, /\n      sha:\n        description: [^\n]+\n        required: false\n        type: string\n        default: ''/);
		const releaseStep = workflow.match(/- name: Run release[\s\S]*?npm run release -- "\$\{ARGS\[@\]\}"/)?.[0];
		assert.ok(releaseStep, "expected the release step");
		// The sha reaches the shell through env, never pasted into the script text.
		assert.match(releaseStep, /RELEASE_SHA: \$\{\{ inputs\.sha \}\}/);
		assert.match(releaseStep, /if \[ -n "\$RELEASE_SHA" \]; then\n\s+ARGS\+=\(--sha "\$RELEASE_SHA"\)/);
		assert.doesNotMatch(releaseStep.slice(releaseStep.indexOf("run: |")), /inputs\.sha/);
	});

	it("keeps binary package scripts shell-executable", () => {
		assert.doesNotMatch(codingAgentPackage.scripts["copy-binary-assets"], /&&\s*&&/);
	});
});

describe("release step TypeScript heap", () => {
	it("runs the release's npm run check with the same heap as the CI Check step", () => {
		const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
		const ciCheck = ci.match(/- name: Check\n[\s\S]*?run: npm run check/)?.[0];
		assert.ok(ciCheck, "expected the CI Check step");
		const ciHeap = ciCheck.match(/NODE_OPTIONS: (--max-old-space-size=\d+)/)?.[1];
		assert.ok(ciHeap, "expected a heap size on the CI Check step");
		const release = workflow.match(/- name: Run release\n[\s\S]*?\n        run: \|/)?.[0];
		assert.ok(release, "expected the Run release step");
		assert.equal(release.match(/NODE_OPTIONS: (--max-old-space-size=\d+)/)?.[1], ciHeap);
	});
});

describe("publish-only builds the tagged commit", () => {
	const checkout = workflow.match(/- name: Checkout\n[\s\S]*?(?=\n      - name: )/)?.[0];
	const guard = workflow.match(/- name: Refuse to publish anything but the tagged commit\n[\s\S]*?(?=\n      - name: )/)?.[0];

	it("pins the native and JS checkouts to the dispatch SHA, except for a tag rehearsal", () => {
		const { pack, "native-prebuilds": native } = parse(workflow).jobs;
		const ref = pack.steps.find(step => step.name === "Checkout").with.ref;
		assert.ok(checkout);
		assert.equal(native.with.ref, ref);
		for (const dry_run of [false, true]) {
			const github = { sha: "a".repeat(40) };
			const inputs = { dry_run, version: "2026.12.30", "publish-only": true };
			assert.equal(evaluateExpression(ref.slice(3, -2), { github, inputs }), dry_run ? "refs/tags/v2026.12.30" : github.sha);
		}
	});

	it("requires dispatch, checkout and tag to agree live and still checks the tag in a dry run", () => {
		const check = parse(workflow).jobs.pack.steps.find(step => step.id === "tagged");
		assert.equal(check.env.DRY_RUN, "${{ inputs.dry_run }}");
		const run = (dry, head, tag) => spawnSync("bash", ["-e", "-c", `
			git() { if [ "$2" = HEAD ]; then echo "$HEAD_SHA"; else echo "$TAG_SHA"; fi; }
			${check.run}`], { env: { HEAD_SHA: head, TAG_SHA: tag, GITHUB_SHA: "dispatch", GITHUB_OUTPUT: "/dev/null", DRY_RUN: String(dry) } }).status;
		assert.equal(run(false, "dispatch", "dispatch"), 0);
		assert.notEqual(run(false, "other", "other"), 0);
		assert.notEqual(run(false, "dispatch", "other"), 0);
		assert.equal(run(true, "other", "other"), 0);
		assert.notEqual(run(true, "other", "dispatch"), 0);
	});

	it("refuses to publish when HEAD is not the tag's commit, before anything is installed or built", () => {
		assert.ok(guard, "expected the tagged-commit guard step");
		assert.match(guard, /if: inputs\.publish-only == true/);
		assert.match(guard, /git rev-parse --verify "refs\/tags\/v\$\{EXPECTED_VERSION\}\^\{commit\}"/);
		assert.match(guard, /test "\$head_commit" = "\$tag_commit" \|\|/);
		assert.ok(
			workflow.indexOf("- name: Refuse to publish anything but the tagged commit") <
				workflow.indexOf("- name: Install dependencies"),
			"the guard runs before dependencies are installed",
		);
	});
});

describe("publish-only native addons and inputs", () => {
	const nativeWorkflow = readFileSync(new URL("../.github/workflows/native-prebuilds.yml", import.meta.url), "utf8");

	it("builds the native prebuilds from the same tag as the JS", () => {
		const call = workflow.match(/  native-prebuilds:\n[\s\S]*?(?=\n  [a-z-]+:\n)/)?.[0];
		assert.ok(call, "expected the native-prebuilds job");
		assert.equal(parse(workflow).jobs["native-prebuilds"].with.ref, parse(workflow).jobs.pack.steps.find(step => step.name === "Checkout").with.ref);
		assert.match(nativeWorkflow, /workflow_call:\s+inputs:[\s\S]*?\n      ref:\n[\s\S]*?default: ''/);
		const checkout = nativeWorkflow.match(/- name: Checkout\n[\s\S]*?(?=\n      - name: )/)?.[0];
		assert.ok(checkout, "expected the native-prebuilds Checkout step");
		assert.match(checkout, /ref: \$\{\{ inputs\.ref \|\| '' \}\}/);
	});

	it("fails an empty publish-only version with the guard's message before native-prebuilds runs", () => {
		const job = workflow.match(/  require-version:\n[\s\S]*?(?=\n  [a-z-]+:\n)/)?.[0];
		assert.ok(job, "expected the require-version job");
		for (const fields of [{ version: "" }, { version: "2026.10.23-1", hotfix_prs: "42" }]) {
			const started = startedJobs(workflow, { "publish-only": true, ...fields });
			assert.ok(started.includes("require-version"));
			assert.ok(!started.includes("native-prebuilds"));
			assert.ok(!started.includes("release"));
		}
		const script = job.match(/run: \|\n([\s\S]*)/)?.[1].replace(/^ {10}/gm, "");
		assert.ok(script, "expected the guard script");
		const run = (version) => spawnSync("bash", ["-c", script], { env: { PATH: process.env.PATH, EXPECTED_VERSION: version }, encoding: "utf8" });
		const empty = run("");
		assert.equal(empty.status, 1);
		assert.match(empty.stderr, /publish-only requires an explicit version/);
		assert.equal(run("2026.10.23-1").status, 0);
	});

	it("reports the published commit in the run summary for publish-only, and the dispatch commit otherwise", () => {
		const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
		const render = (publishOnly) => {
			const step = workflowJob(workflow, publishOnly ? "pack" : "stamp").match(/- name: Workflow summary\n[\s\S]*?run: \|\n([\s\S]*?)(?=\n\n|\n      - name: |$)/)?.[1];
			assert.ok(step, "expected the Workflow summary script");
			const script = step
				.replace(/^ {10}/gm, "")
				.replaceAll("${{ inputs.publish-only }}", String(publishOnly))
				.replace(/commit="\$\{\{[^}]*\}\}"/, 'commit="DISPATCHSHA"')
				.replace(/\$\{\{[^}]*\}\}/g, "x");
			const summary = join(mkdtempSync(join(tmpdir(), "publish-summary-")), "summary.md");
			const result = spawnSync("bash", ["-c", script], {
				encoding: "utf8",
				env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: summary },
			});
			assert.equal(result.status, 0, result.stderr);
			return readFileSync(summary, "utf8").match(/\| Commit \| (.*) \|/)?.[1];
		};
		assert.equal(render(true), head);
		assert.equal(render(false), "DISPATCHSHA");
		// The publishing job has no full checkout: it reports the commit the pack job verified against the tag.
		assert.match(workflowJob(workflow, "release"), /\n          commit="\$\{\{ needs\.pack\.outputs\.commit \|\| 'unknown' \}\}"\n/);
	});
});

/** The jobs of `text` that a dispatch on main with `changed` inputs starts, when every started job succeeds. */
function startedJobs(text, changed) {
	const { on, jobs } = parse(text);
	const inputs = Object.fromEntries(Object.entries(on.workflow_dispatch.inputs).map(([name, input]) => [name, input.default]));
	const context = { inputs: { ...inputs, ...changed }, github: { ref: "refs/heads/main" }, needs: {} };
	const run = (name) => {
		if (context.needs[name]) return context.needs[name];
		const { if: condition = "${{ true }}", needs = [] } = jobs[name];
		const upstream = [needs].flat().map(run);
		const ready = condition.includes("always()") || condition.includes("cancelled()") || upstream.every(({ result }) => result === "success");
		const starts = ready && isTruthy(evaluateExpression(condition.slice(3, -2), context));
		context.needs[name] = starts ? { result: "success", outputs: { ready: "true" } } : { result: "skipped", outputs: {} };
		return context.needs[name];
	};
	return Object.keys(jobs).filter((name) => run(name).result === "success").sort();
}

describe("bundled shell mode (senpi#9103)", () => {
	it("starts only the shell jobs, whatever else the dispatch sets, and a dry run waits for nothing", () => {
		for (const others of [{}, { "publish-only": true, version: "2026.12.22" }, { force_tests: true }]) {
			assert.deepEqual(startedJobs(workflow, { shell_run_id: "7", ...others }), ["pool", "shell-pack", "shell-release", "shell-verify", "shell-wait"]);
		}
		assert.deepEqual(startedJobs(workflow, { shell_run_id: "7", dry_run: true }), ["shell-pack"]);
	});

	it("starts only the read-only rehearsal for a dry publish and preserves live modes", () => {
		assert.deepEqual(startedJobs(workflow, { "publish-only": true, dry_run: true, version: "2026.12.22" }), ["native-prebuilds", "pack", "rehearse"]);
		assert.deepEqual(startedJobs(workflow, {}), ["early-native-prebuilds", "pool", "preflight", "push-credential", "push-release", "stamp"]);
		assert.deepEqual(startedJobs(workflow, { dry_run: true }), ["pool", "preflight", "stamp"]);
		assert.deepEqual(startedJobs(workflow, { "publish-only": true, version: "2026.12.22" }), ["native-prebuilds", "pack", "pool", "release", "verify-npm-readback", "wait-npm-propagation"]);
		assert.deepEqual(startedJobs(workflow, { "publish-only": true, version: "2026.12.22", build_run_id: "42" }),
			["finalize-github-release", "native-prebuilds", "pack", "pool", "release", "wait-npm-propagation"]);
		assert.deepEqual(startedJobs(workflow, { "publish-only": true, version: "2026.12.22", build_run_id: "42", native_sha256: "{}" }),
			["finalize-github-release", "pack", "pool", "release", "wait-npm-propagation"]);
	});

	it("turns red when a job that starts a release loses its shell_run_id condition", () => {
		for (const [name, inputs] of [["preflight", {}], ["push-credential", {}], ["require-version", { "publish-only": true }], ["native-prebuilds", { "publish-only": true, version: "2026.12.22" }]]) {
			const job = workflowJob(workflow, name);
			const copy = workflow.replace(job, job.replace(" && inputs.shell_run_id == ''", ""));
			assert.notEqual(copy, workflow, name);
			assert.ok(startedJobs(copy, { shell_run_id: "7", ...inputs }).includes(name), name);
		}
	});
});
