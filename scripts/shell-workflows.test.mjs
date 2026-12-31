import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse, stringify } from "yaml";
import { SHELL_TARGETS } from "./shell-pin.mjs";
import { evaluateExpression, isTruthy } from "./workflow-text.test-support.mjs";

const source = readFileSync(new URL("../.github/workflows/shell-prebuild.yml", import.meta.url), "utf8");
const conformanceWorkflowSource = readFileSync(new URL("../.github/workflows/shell-conformance.yml", import.meta.url), "utf8");
const e2eWorkflowSource = readFileSync(new URL("../.github/workflows/shell-e2e.yml", import.meta.url), "utf8");
const pinVerifySource = readFileSync(new URL("../.github/workflows/shell-pin-verify.yml", import.meta.url), "utf8");
const noticesWorkflowSource = readFileSync(new URL("../.github/workflows/shell-notices.yml", import.meta.url), "utf8");

function verifyBuild(text) {
	const { jobs: { build } } = parse(text);
	const rows = build.strategy.matrix.include;
	assert.deepEqual(rows.map(({ runner, target, host, machine, artifact }) => [runner, target, host, machine, artifact]), [
		["windows-latest", "x86_64-pc-windows-msvc", "win32-x64", "x64", "senpi-shell-win32-x64"],
		["windows-11-arm", "aarch64-pc-windows-msvc", "win32-arm64", "ARM64", "senpi-shell-win32-arm64"],
	]);
	const { steps } = build;
	assert.match(steps.find(step => step.run?.includes("Enter-VsDevShell")).run, /TARGET.*aarch64.*arm64/s);
	for (const item of [build, ...rows, ...steps]) {
		assert.equal(item["continue-on-error"] ?? false, false, "both architectures must be required");
	}
	assert.equal(build.if, undefined);
	const checkout = steps.findIndex(step => step.run?.includes("--assert-checkout upstream"));
	assert.ok(checkout >= 0);
	assert.equal(steps[checkout].if, undefined, "both architectures must assert the checkout");
	const cargo = steps.findIndex(step => /\bcargo\s/.test(step.run));
	assert.ok(cargo > checkout, "checkout assertion must precede every cargo command");
	const scan = steps.findIndex(step => step.run?.includes("MpCmdRun.exe"));
	const upload = steps.findIndex(step => step.uses?.startsWith("actions/upload-artifact@"));
	assert.ok(scan > cargo && upload > scan, "Defender must scan before upload");
	assert.match(
		steps[scan].run,
		/try \{ Update-MpSignature -ErrorAction Stop \} catch \{ \$update = .*\}\n[\s\S]*MpCmdRun\.exe/,
		"a failed signature update must not stop the scan",
	);
	assert.match(steps[scan].run, /\$code -ne 0 -or -not \(\$output -match 'found no threats'\)/, "only a finished clean scan passes");
	assert.match(steps[scan].run, /AMEngineVersion[\s\S]*AntivirusSignatureVersion[\s\S]*AntivirusSignatureAge[\s\S]*throw "Defender engine or signature unknown/);
	const noticesStep = steps.find(step => step.name === "Generate and verify notices");
	assert.ok(noticesStep, "notices verification step must exist");
	assert.match(noticesStep.run, /cargo --config 'resolver\.feature-unification="package"' tree --locked -p omp-shell --edges normal,build --target \$env:TARGET --format "\{p\}" --prefix none/);
	assert.match(noticesStep.run, /shell-notices-check\.mjs --tree \$tree --notices \$notices/);
	assert.doesNotMatch(noticesStep.run, /shell-notices-augment\.mjs/);
	assert.doesNotMatch(noticesStep.run, /cargo metadata/);
	assert.equal(steps[scan].if, undefined);
	assert.equal(steps[upload].if, undefined);
	assert.equal(steps[upload].with.name, "${{ matrix.artifact }}");
	for (const step of steps) {
		for (const line of (step.run ?? "").split("\n")) {
			if (/^\s*cargo\s+(test|build)\b/.test(line)) assert.match(line, /^\s*cargo --config 'resolver\.feature-unification="package"' (test|build) /, "the shell-only build stays package-scoped");
		}
	}
}

function verifyConformanceGate(text) {
	const { jobs } = parse(text);
	const gate = jobs.conformance;
	assert.ok(gate, "built artifacts must have a conformance gate");
	assert.equal(gate.needs, "build");
	assert.equal(gate.uses, "./.github/workflows/shell-conformance.yml");
	assert.deepEqual(gate.strategy.matrix.include, [
		{ runner: "windows-latest", host: "x64", artifact: "senpi-shell-win32-x64", leg: "oracle" },
		{ runner: "windows-latest", host: "x64", artifact: "senpi-shell-win32-x64", leg: "git-free" },
		{ runner: "windows-11-arm", host: "arm64", artifact: "senpi-shell-win32-arm64", leg: "oracle" },
		{ runner: "windows-11-arm", host: "arm64", artifact: "senpi-shell-win32-arm64", leg: "git-free" },
	]);
	assert.deepEqual(gate.with, {
		artifact: "${{ matrix.artifact }}",
		runner: "${{ matrix.runner }}",
		leg: "${{ matrix.leg }}",
	});
	assert.equal(gate.permissions.contents, "read");
}

function verifyShellWorkflow(text) {
	const { on, jobs } = parse(text);
	for (const [id, job] of Object.entries(jobs)) {
		if ("pull_request" in on) assert.doesNotMatch(JSON.stringify([job["runs-on"], job.strategy]), /windows|macos/i, `${id}: no Windows or macOS runner on a pull request`);
		for (const { uses } of job.steps ?? []) if (uses) assert.match(uses, /@[0-9a-f]{40}$/, `${id}: actions are pinned by commit`);
	}
}

function verifyConformanceSteps(text) {
	const { steps } = parse(text).jobs.conformance;
	const inputs = steps.findIndex(step => step.run?.includes("shell-conformance-summary.mjs --check-inputs"));
	const suite = steps.findIndex(step => step.run?.includes("conformance.test.ts"));
	assert.ok(inputs >= 0 && suite > inputs, "inputs are checked before the suite");
	const { run } = steps[suite];
	assert.ok(run.indexOf("shell-conformance-summary.mjs --log $log") > run.indexOf("conformance.test.ts"), "each leg must run the summary script");
	assert.match(run, /if \(\$match -ne \$launcher\) \{ throw/, "only the WSL launcher may answer where.exe bash");
	for (const step of steps) assert.equal(step["continue-on-error"], undefined);
}

test("shell workflows pin actions and keep Windows runners off pull requests", () => {
	for (const text of [source, conformanceWorkflowSource, noticesWorkflowSource, e2eWorkflowSource, pinVerifySource]) verifyShellWorkflow(text);
	const job = { "runs-on": "windows-latest", steps: [] };
	assert.throws(() => verifyShellWorkflow(stringify({ on: { pull_request: {} }, jobs: { job } })), /no Windows or macOS runner/);
	job.steps = [{ uses: "actions/checkout@v7" }];
	assert.throws(() => verifyShellWorkflow(stringify({ on: { push: {} }, jobs: { job } })), /pinned by commit/);
});

test("each conformance leg checks its inputs and ends with the summary script", () => {
	verifyConformanceSteps(conformanceWorkflowSource);
	const without = conformanceWorkflowSource.replace(/^.*shell-conformance-summary\.mjs --log.*\n/m, "");
	assert.throws(() => verifyConformanceSteps(without), /each leg must run the summary script/);
});

test("rejects a signature update that can stop the scan", () => {
	const bare = source.replace(/try \{ Update-MpSignature -ErrorAction Stop \} catch .*/, "Update-MpSignature");
	assert.throws(() => verifyBuild(bare), /must not stop the scan/);
});

test("prebuild only runs manually or on relevant pushes to main", () => {
	const { on } = parse(source);
	assert.deepEqual(Object.keys(on).sort(), ["push", "workflow_dispatch"]);
	assert.deepEqual(on.push, {
		branches: ["main"],
		paths: ["native/shell/**", "scripts/shell-pin.mjs", "scripts/shell-notices-check.mjs", "scripts/shell-conformance-summary.mjs",
			".github/workflows/shell-prebuild.yml", ".github/workflows/shell-conformance.yml",
			"packages/coding-agent/test/shell-conformance/**"],
	});
});

test("both Windows builds require checkout verification and Defender", () => verifyBuild(source));
test("built x64 and arm64 artifacts run both conformance legs", () => verifyConformanceGate(source));

test("macOS and Linux build every other target from the checked commit and test the uploaded program", () => {
	const { "build-unix": build, "conformance-unix": conformance } = parse(source).jobs;
	const others = SHELL_TARGETS.filter((target) => !target.startsWith("win32-"));
	for (const job of [build, conformance]) {
		assert.deepEqual(job.strategy.matrix.include.map(({ host }) => host), others);
		for (const item of [job, ...job.strategy.matrix.include, ...job.steps]) assert.equal(item["continue-on-error"], undefined, "every target is required");
		assert.equal(job.if, undefined);
	}
	// scripts/shell-release-guard.mjs finds the jobs by these names.
	assert.equal(build.name, "build (${{ matrix.runner }}, ${{ matrix.host }})");
	assert.equal(conformance.name, "shell conformance (${{ matrix.host }} / oracle)");
	assert.equal(conformance.needs, "build-unix");
	const at = (text) => build.steps.findIndex(({ run }) => run?.includes(text));
	assert.ok(at("--assert-checkout upstream") >= 0 && at("--profile ci -p omp-shell") > at("--assert-checkout upstream"), "checkout assertion must precede the build");
	const upload = build.steps.find(({ uses }) => uses?.startsWith("actions/upload-artifact@"));
	const download = conformance.steps.find(({ uses }) => uses?.startsWith("actions/download-artifact@"));
	assert.equal(download.with.name, upload.with.name);
	assert.ok(conformance.steps.at(-1).run.includes("shell-conformance-summary.mjs --log"), "a run that collected nothing must fail");
});

test("rejects checkout verification moved after the build", () => {
	const workflow = parse(source);
	const { steps } = workflow.jobs.build;
	const [check] = steps.splice(steps.findIndex(step => step.run?.includes("--assert-checkout")), 1);
	steps.splice(steps.findIndex(step => /\bcargo\b.*\bbuild\b/.test(step.run ?? "")) + 1, 0, check);
	assert.throws(() => verifyBuild(stringify(workflow)), /checkout assertion/);
});

test("rejects a best-effort arm64 build", () => {
	const workflow = parse(source);
	workflow.jobs.build.strategy.matrix.include.find(row => row.host === "win32-arm64")["continue-on-error"] = true;
	assert.throws(() => verifyBuild(stringify(workflow)), /both architectures must be required/);
});

test("PR-time shell notices workflow verifies every target on notice and dependency changes", () => {
	const { on, jobs } = parse(noticesWorkflowSource);
	assert.deepEqual(Object.keys(on).sort(), ["pull_request", "push", "workflow_dispatch"]);
	const expectedPaths = [
		"Cargo.lock",
		"native/shell/**",
		"scripts/shell-notices-*",
		"scripts/shell-pin.mjs",
		".github/workflows/shell-notices.yml",
		".github/workflows/shell-prebuild.yml",
	];
	assert.deepEqual(on.pull_request.paths, expectedPaths);
	assert.deepEqual(on.push, { branches: ["main"], paths: expectedPaths });
	const steps = jobs.verify.steps;
	const checkout = steps.findIndex(step => step.run?.includes("--assert-checkout upstream"));
	const cargo = steps.findIndex(step => /\bcargo\s/.test(step.run));
	assert.ok(checkout >= 0 && cargo > checkout, "checkout assertion must precede every cargo command");
	const verifyStep = steps.find(step => step.name === "Generate and verify notices for every target");
	assert.ok(verifyStep);
	for (const system of ["pc-windows-msvc", "apple-darwin", "unknown-linux-gnu"]) assert.ok(verifyStep.run.includes(`{x86_64,aarch64}-${system}`), system);
	assert.match(verifyStep.run, /cargo about generate --manifest-path crates\/shell\/Cargo\.toml --target "\$target"/);
	assert.match(verifyStep.run, /cargo --config 'resolver\.feature-unification="package"' tree --locked -p omp-shell --edges normal,build --target "\$target" --format "\{p\}" --prefix none/);
	assert.match(verifyStep.run, /shell-notices-check\.mjs --tree "\$tree" --notices "\$notices"/);
});

test("conformance workflow selects the built host native PTY addon without matching checked-in darwin-arm64", () => {
	const { jobs } = parse(conformanceWorkflowSource);
	const installStep = jobs.conformance.steps.find(step => step.name === "Install and require native PTY");
	assert.ok(installStep);
	assert.match(installStep.run, /Get-ChildItem crates\/senpi-pty -Filter "senpi_pty\.\$target\*\.node"/);
});

test("the install matrix runs on both Windows architectures after a merge, and only for a published shell", () => {
	const { on, jobs } = parse(e2eWorkflowSource);
	assert.deepEqual(Object.keys(on).sort(), ["push", "workflow_dispatch"]);
	assert.deepEqual(on.push, {
		branches: ["main"],
		paths: ["native/shell/pin.json", "scripts/stage-bundled-shell.mjs", "scripts/shell-install-matrix.mjs",
			"scripts/generate-senpi-shell-platform-lock.mjs", ".github/workflows/shell-e2e.yml"],
	});
	const matrix = jobs["install-matrix"];
	assert.deepEqual(matrix.strategy, { "fail-fast": false, matrix: { runner: ["windows-latest", "windows-11-arm"] } });
	for (const [published, runs] of [["null", false], ['{"version":"1.0.0"}', true]]) {
		assert.equal(isTruthy(evaluateExpression(matrix.if, { needs: { pack: { outputs: { published } } } })), runs);
	}
	const measure = matrix.steps.findIndex(({ run }) => run?.includes("shell-install-matrix.mjs --packed packed --logs shell-install-logs"));
	const upload = matrix.steps[measure + 1];
	assert.ok(measure > 0 && upload.uses.startsWith("actions/upload-artifact@"));
	assert.equal(upload.if, "always()", "the installer messages of a failed row are the ones to read");
	assert.equal(upload.with.path, "shell-install-logs");
	for (const item of [matrix, ...matrix.steps]) assert.equal(item["continue-on-error"], undefined);
	assert.ok(jobs.pack.steps.some(({ run }) => run?.includes("shell-install-matrix.mjs --pack ")));
});

test("pin-verify runs for every change that chooses the shell an install gets, and ends with the staged tree", () => {
	const { on, jobs } = parse(pinVerifySource);
	assert.deepEqual(on.push, { branches: ["main"], paths: on.pull_request.paths });
	for (const path of ["native/shell/pin.json", "packages/coding-agent/package.json", "packages/coding-agent/install-lock/**", "package-lock.json", "bun.lock"]) {
		assert.ok(on.pull_request.paths.includes(path), path);
	}
	const commands = jobs["pin-verify"].steps.flatMap(({ run }) => run?.trim().split("\n") ?? []);
	const staged = '--dest "$RUNNER_TEMP/pin" --targets win32-x64,win32-arm64';
	assert.deepEqual(commands, [
		"node scripts/shell-pin.mjs --check",
		"node scripts/shell-artifact-verify.mjs",
		"node scripts/generate-senpi-shell-platform-lock.mjs --check",
		`node scripts/stage-bundled-shell.mjs ${staged} --from-registry`,
		`node scripts/stage-bundled-shell.mjs ${staged} --verify`,
	]);
});
