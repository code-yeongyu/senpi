import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { candidatePin, OTHER_COMMIT, tempDir, writeCheckout, writeFakeCommand } from "./shell-package.test-support.mjs";
import { assertNeverAttempted, assertShellDispatch, assertTestedRun, assertUnpublished } from "./shell-release-guard.mjs";

const workflow = (file) => parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));
const RUN_COMMIT = "1".repeat(40);
const DISPATCHED = "2".repeat(40);
const X64 = "@code-yeongyu/senpi-shell-win32-x64";
const ARM64 = "@code-yeongyu/senpi-shell-win32-arm64";

/** The job names GitHub gives a shell-prebuild.yml run, rendered from the workflow files themselves. */
function prebuildJobNames() {
	const { build, conformance } = workflow("shell-prebuild.yml").jobs;
	const render = (name, context) => name.replace(/\$\{\{ (\w+)\.(\w+)[^}]*\}\}/g, (_match, scope, key) => context[scope][key]);
	const called = workflow("shell-conformance.yml").jobs.conformance.name;
	return [
		...build.strategy.matrix.include.map((row) => `build (${Object.values(row).join(", ")})`),
		...conformance.strategy.matrix.include.map((matrix) => `${render(conformance.name, { matrix })} / ${render(called, { inputs: matrix })}`),
	];
}

const greenRun = () => ({
	run: { id: 7, path: ".github/workflows/shell-prebuild.yml", event: "push", head_branch: "main", head_sha: RUN_COMMIT, status: "completed", conclusion: "success" },
	jobs: prebuildJobNames().map((name) => ({ name, status: "completed", conclusion: "success" })),
	relation: "ahead",
	testedPin: structuredClone(candidatePin),
	pin: structuredClone(candidatePin),
});
const onMain = { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main" };
/** Every input of publish-npm.yml at its default, plus the shell run. */
const shellInputs = () => ({
	...Object.fromEntries(Object.entries(workflow("publish-npm.yml").on.workflow_dispatch.inputs).map(([name, input]) => [name, input.default])),
	shell_run_id: "7",
});

test("admits a shell-only dispatch on main, dry or live", () => {
	assertShellDispatch({ env: onMain, inputs: shellInputs() });
	assertShellDispatch({ env: onMain, inputs: { ...shellInputs(), pool: "hosted" } });
	assertShellDispatch({ env: onMain, inputs: { ...shellInputs(), dry_run: true } });
});

test("refuses a dispatch off main, dry run included", () => {
	for (const dry_run of [false, true]) {
		assert.throws(() => assertShellDispatch({ env: { ...onMain, GITHUB_REF: "refs/heads/topic" }, inputs: { ...shellInputs(), dry_run } }), /only from refs\/heads\/main; this run was dispatched on refs\/heads\/topic/);
	}
});

test("refuses every other input of the workflow by name", () => {
	const others = Object.entries(shellInputs()).filter(([name]) => name !== "shell_run_id" && name !== "dry_run");
	assert.ok(others.length >= 9);
	for (const [name, value] of others) {
		const inputs = { ...shellInputs(), [name]: value === false ? true : "set" };
		assert.throws(() => assertShellDispatch({ env: onMain, inputs }), new RegExp(`clear these inputs: ${name}$`));
	}
});

test("admits a green main run started by a push or a dispatch, on this commit or an ancestor", () => {
	assertTestedRun(greenRun());
	const dispatched = greenRun();
	dispatched.run.event = "workflow_dispatch";
	dispatched.relation = "identical";
	assertTestedRun(dispatched);
});

test("refuses a run that did not test today's candidate on main, and names the reason", () => {
	const conformance = (facts) => facts.jobs.find(({ name }) => name.includes("arm64 / git-free"));
	const cases = [
		["another workflow", (facts) => (facts.run.path = ".github/workflows/ci.yml"), /belongs to \.github\/workflows\/ci\.yml/],
		["a pull request run", (facts) => (facts.run.event = "pull_request"), /was started by pull_request/],
		["another branch", (facts) => (facts.run.head_branch = "topic"), /ran on topic, not main/],
		["a failed run", (facts) => (facts.run.conclusion = "failure"), /is failure, not success/],
		["a running run", (facts) => Object.assign(facts.run, { status: "in_progress", conclusion: null }), /is in_progress, not success/],
		["a skipped conformance leg", (facts) => (conformance(facts).conclusion = "skipped"), /has conformance arm64 \/ git-free skipped/],
		["a missing conformance leg", (facts) => (facts.jobs = facts.jobs.filter((job) => job !== conformance(facts))), /has 0 jobs for conformance arm64 \/ git-free/],
		["a missing build", (facts) => (facts.jobs = facts.jobs.filter(({ name }) => !name.includes("win32-x64, "))), /has 0 jobs for build win32-x64/],
		["a commit main does not contain", (facts) => (facts.relation = "diverged"), /is not an ancestor of the dispatched commit \(diverged\)/],
		["another candidate commit", (facts) => (facts.pin.candidate.commit = OTHER_COMMIT), new RegExp(`tested candidate .*, main now has .*${OTHER_COMMIT}`)],
		["another candidate version", (facts) => (facts.pin.candidate.version = "1.2.4"), /main now has .*1\.2\.4/],
		["a promoted pin", (facts) => (facts.pin.candidate = null), /has no candidate to publish/],
	];
	for (const [name, change, message] of cases) {
		const facts = greenRun();
		change(facts);
		assert.throws(() => assertTestedRun(facts), message, name);
	}
});

const WINDOWS = ["win32-x64", "win32-arm64"];

test("publishes a version only when npm knows both names and has neither arch of it", () => {
	const registry = (specs) => (spec) => (specs.includes(spec) ? spec : null);
	assertUnpublished({ version: "1.2.3", targets: WINDOWS, view: registry([X64, ARM64, `${X64}@1.2.2`]) });
	assert.throws(() => assertUnpublished({ version: "1.2.3", targets: WINDOWS, view: registry([X64]) }), /does not know these .*senpi-shell-win32-arm64/);
	assert.throws(() => assertUnpublished({ version: "1.2.3", targets: WINDOWS, view: registry([X64, ARM64, `${X64}@1.2.3`]) }), /1\.2\.3 is abandoned: npm has it for @code-yeongyu\/senpi-shell-win32-x64 only\. .*next patch version/);
	assert.throws(() => assertUnpublished({ version: "1.2.3", targets: WINDOWS, view: registry([X64, ARM64, `${X64}@1.2.3`, `${ARM64}@1.2.3`]) }), /already published for every target/);
});

test("a run has to have built and tested every target the candidate names", () => {
	const facts = greenRun();
	for (const pin of [facts.pin, facts.testedPin]) pin.candidate.targets = [...WINDOWS, "linux-x64"];
	assert.throws(() => assertTestedRun(facts), /has 0 jobs for build linux-x64/);
	facts.jobs.push({ name: "build (ubuntu-latest, linux-x64)", conclusion: "success" });
	assert.throws(() => assertTestedRun(facts), /has 0 jobs for conformance linux-x64 \/ oracle/);
	facts.jobs.push({ name: "shell conformance (linux-x64 / oracle) / conformance", conclusion: "success" });
	assertTestedRun(facts);
});

const attempt = (x64, arm64, extra = {}) => ({
	name: "Bundled shell release", run_id: 40, run_attempt: 1,
	steps: [{ name: "Publish win32-x64", conclusion: x64 }, { name: "Publish win32-arm64", conclusion: arm64 }], ...extra,
});

test("reads from earlier attempts whether npm accepted the version, because npm answers 404 during its scan", () => {
	const refuse = (...attempts) => () => assertNeverAttempted({ version: "1.2.3", targets: WINDOWS, attempts });
	refuse()();
	refuse(attempt("skipped", "skipped"), attempt("failure", "skipped"))();
	assert.throws(refuse(attempt("success", "success")), /already published by run 40\. A 404 from npm means its scan is not over: re-run that run's failed availability check, never publish again/);
	for (const half of [attempt("success", "failure"), attempt("success", "cancelled"), attempt("cancelled", "skipped"), attempt("success", null), { ...attempt(), steps: [] }]) {
		assert.throws(refuse(attempt("failure", "skipped"), half), /1\.2\.3 is abandoned: run 40 ended with .*next patch version/);
	}
});

test("the command reads the run from GitHub and the versions from npm, and stops before either on a bad dispatch", (t) => {
	const dir = tempDir(t);
	const checkout = writeCheckout(join(dir, "checkout"), ["shell-release-guard.mjs", "shell-pin.mjs", "npm-registry.mjs", "registry-packages.mjs", "release-ref-guard.mjs"], candidatePin);
	const { run, jobs, testedPin } = greenRun();
	const bin = join(dir, "bin");
	writeFakeCommand(bin, "gh", `
const answers = ${JSON.stringify({
	"repos/o/r/actions/runs/7": run,
	"repos/o/r/actions/runs/7/jobs?per_page=100": { jobs },
	[`repos/o/r/contents/native/shell/pin.json?ref=${RUN_COMMIT}`]: testedPin,
	"repos/o/r/actions/runs/40": { path: ".github/workflows/publish-npm.yml", head_branch: "main" },
	"repos/o/r/actions/runs/41": { path: ".github/workflows/ci.yml", head_branch: "main" },
	"repos/o/r/actions/runs/40/jobs?filter=all&per_page=100": { jobs: [attempt("success", "success")] },
})};
const path = process.argv[3];
if (path === "repos/o/r/actions/artifacts?name=senpi-shell-packed-1.2.3&per_page=100") {
	console.log(JSON.stringify({ artifacts: process.env.RECORDS.split(" ").filter(Boolean).map((id) => ({ workflow_run: { id } })) }));
	process.exit(0);
}
if (path === "repos/o/r/compare/${RUN_COMMIT}...${DISPATCHED}") console.log("ahead");
else if (path in answers) console.log(JSON.stringify(answers[path]));
else { console.error("unexpected gh " + path); process.exit(1); }
`);
	writeFakeCommand(bin, "npm", `
if (process.env.NPM_HAS.split(" ").includes(process.argv[3])) console.log('"found"');
else { console.error("npm error code E404"); process.exit(1); }
`);
	const guard = (inputs, npmHas, { records = "", runId = "50" } = {}) =>
		spawnSync(process.execPath, [join(checkout, "scripts/shell-release-guard.mjs"), "--run", "7"], {
			encoding: "utf8",
			env: {
				...onMain,
				PATH: `${bin}${delimiter}${process.env.PATH}`,
				GITHUB_REPOSITORY: "o/r",
				GITHUB_SHA: DISPATCHED,
				DISPATCH_INPUTS: JSON.stringify(inputs),
				GITHUB_RUN_ID: runId,
				GITHUB_RUN_ATTEMPT: "1",
				RECORDS: records,
				NPM_HAS: npmHas,
			},
		});
	const admitted = guard(shellInputs(), `${X64} ${ARM64}`);
	assert.equal(admitted.status, 0, admitted.stderr);
	assert.match(admitted.stdout, /1\.2\.3 may be published from it/);
	const names = `${X64} ${ARM64}`;
	const scanning = guard(shellInputs(), names, { records: "40" });
	assert.equal(scanning.status, 1, "npm answers 404 for both versions, the earlier run published them");
	assert.match(scanning.stderr, /::error::1\.2\.3 was already published by run 40/);
	assert.equal(guard(shellInputs(), names, { records: "41" }).status, 0, "another workflow's artifact is no publication");
	assert.equal(guard(shellInputs(), names, { records: "40", runId: "40" }).status, 0, "this very attempt is not an earlier one");
	const half = guard(shellInputs(), `${X64} ${ARM64} ${ARM64}@1.2.3`);
	assert.equal(half.status, 1);
	assert.match(half.stderr, /::error::1\.2\.3 is abandoned/);
	const mixed = guard({ ...shellInputs(), "publish-only": true }, "");
	assert.equal(mixed.status, 1);
	assert.match(mixed.stderr, /clear these inputs: publish-only/);
});
