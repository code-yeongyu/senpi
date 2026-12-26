#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { HEAVY_JOBS, PLATFORM_JOBS, verifyNeeds } from "./ci-platform-scope.mjs";
import {
	ALL_EQ_CASES,
	BUNDLED_SHELL_LOCKFILES,
	BUNDLED_SHELL_PATHS,
	CODING_AGENT_RUNTIME_PACKAGES,
	EQ_UNREACHED_PACKAGES,
	eqSkipReason,
	selectEqCases,
	touchesCodingAgent,
} from "./ci-prompt-eq-scope.mjs";
import { evaluateExpression, isTruthy } from "./workflow-text.test-support.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(new URL("./ci-prompt-eq-scope.mjs", import.meta.url));
const { jobs } = parse(readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8"));

// The paths #9311 (work-custody payload and write guard) changed. Under the prompt-text allow-list it selected no case,
// merged with EQ skipped, and main then failed E08, E16 and E20 on the dropped custody payload (senpi#9326).
const PR_9311 = [
	"changes/unreleased/9311.md",
	"packages/coding-agent/src/core/session-manager.ts",
	"packages/coding-agent/src/core/session-move/write-guard.ts",
	"packages/coding-agent/src/core/work-custody-record.ts",
	"packages/coding-agent/src/core/work-obligations.ts",
	"packages/coding-agent/test/session-manager/session-mirror-budget.test.ts",
	"packages/coding-agent/test/suite/regressions/7603-closed-custody-identity.test.ts",
	"packages/coding-agent/test/suite/regressions/9305-work-custody-payload-and-write-guard.test.ts",
	"packages/coding-agent/test/suite/rpc-release-session-delivery.test.ts",
];

// The paths 12756ec45b changed: a reworded GPT eval-routing sentence E27 records (senpi#8311).
const COMMIT_12756EC45B = [
	"packages/coding-agent/src/core/extensions/builtin/prompt-preset/gpt-6-astra.ts",
	"packages/coding-agent/src/core/extensions/builtin/prompt-preset/gpt-eval-routing.ts",
	"packages/coding-agent/test/suite/prompt-presets-gpt-6-astra.test.ts",
	"packages/coding-agent/test/suite/prompt-presets-native-baseline.json",
	"packages/coding-agent/test/suite/prompt-presets-shared-sections.test.ts",
];

/** Every directory holding a workspace package manifest, from the root `workspaces` globs (one trailing `*` at most). */
function workspaceDirs() {
	const { workspaces } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
	const dirs = [];
	for (const pattern of workspaces) {
		const candidates = pattern.endsWith("/*")
			? readdirSync(join(repoRoot, pattern.slice(0, -2)), { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => `${pattern.slice(0, -1)}${entry.name}`)
			: [pattern];
		for (const dir of candidates) if (existsSync(join(repoRoot, dir, "package.json"))) dirs.push(dir);
	}
	return dirs;
}

/** Workspace directories packages/coding-agent loads at run time: its runtime dependency closure, itself included. */
function codingAgentClosure() {
	const manifests = new Map(workspaceDirs().map((dir) => [dir, JSON.parse(readFileSync(join(repoRoot, dir, "package.json"), "utf8"))]));
	const dirByName = new Map([...manifests].map(([dir, manifest]) => [manifest.name, dir]));
	const closure = new Set();
	const pending = ["packages/coding-agent"];
	while (pending.length > 0) {
		const dir = pending.pop();
		if (closure.has(dir)) continue;
		closure.add(dir);
		const { dependencies = {}, optionalDependencies = {}, peerDependencies = {} } = manifests.get(dir);
		for (const name of Object.keys({ ...dependencies, ...optionalDependencies, ...peerDependencies })) {
			if (dirByName.has(name)) pending.push(dirByName.get(name));
		}
	}
	return { closure, manifests };
}

/** Every file under a directory, repo-relative, skipping node_modules. */
function filesUnder(dir) {
	return readdirSync(join(repoRoot, dir), { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && !entry.parentPath.includes("node_modules"))
		.map((entry) => join(entry.parentPath, entry.name).slice(repoRoot.length));
}

function selectOutputs(stdin, { args = [], cwd } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "ci-prompt-eq-scope-"));
	try {
		const output = join(dir, "output");
		writeFileSync(output, "");
		const run = spawnSync(process.execPath, [script, "select", ...args], {
			cwd,
			encoding: "utf8",
			input: stdin,
			env: { ...process.env, GITHUB_OUTPUT: output },
		});
		assert.equal(run.status, 0, run.stderr);
		return readFileSync(output, "utf8");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const select = (stdin) => selectOutputs(stdin).split("\n").filter((line) => line.startsWith("cases=")).map((line) => `${line}\n`).join("");

describe("EQ selection is a deny-list (senpi#9326)", () => {
	it("runs every case for #9311's diff, which changed session and work-custody code the goldens record", () => {
		assert.equal(selectEqCases(PR_9311), ALL_EQ_CASES);
		assert.equal(select(`${PR_9311.join("\n")}\n`), "cases=*\n");
	});

	it("runs every case for a prompt change the allow-list used to name (senpi#8311, senpi#9283)", () => {
		assert.equal(selectEqCases(COMMIT_12756EC45B), ALL_EQ_CASES);
		for (const path of [
			"packages/coding-agent/src/core/system-prompt.ts",
			"packages/coding-agent/src/core/tools/read-core.ts",
			"packages/senpi-codemode/src/tool/eval-tool.ts",
			"packages/senpi-codemode/src/skill/bun/SKILL.md",
			"packages/senpi-codemode/src/skill/bun/references/test.md",
		]) {
			assert.equal(selectEqCases([path]), ALL_EQ_CASES, path);
		}
	});

	it("fails closed: a path no rule proves harmless runs every case", () => {
		for (const path of [
			"packages/coding-agent/src/core/agent-session.ts",
			"packages/coding-agent/src/modes/rpc/rpc-mode.ts",
			"packages/coding-agent/docs/rpc.md",
			"packages/coding-agent/CHANGELOG.md",
			"packages/ai/src/index.ts",
			"packages/brand-new/src/index.ts",
			"crates/senpi-pty/src/lib.rs",
			"scripts/auto-revert.mjs",
			"package-lock.json",
			"AGENTS.md",
			"packages/coding-agent/src/core/AGENTS.md",
			"newdir/file.txt",
		]) {
			assert.equal(eqSkipReason(path), null, path);
			assert.equal(selectEqCases(["changes/unreleased/1.md", path]), ALL_EQ_CASES, path);
		}
	});

	it("never skips the EQ harness, its cases, fixtures and goldens, test-shaped names included", () => {
		for (const path of [
			".agents/skills/senpi-qa/scripts/scenarios/fused-equivalence-qa.mjs",
			".agents/skills/senpi-qa/scripts/lib/equivalence-normalize.test.mjs",
			".agents/skills/senpi-qa/scenarios/fused-equivalence/golden/linux-x64/E08.json",
			".agents/skills/senpi-qa/scenarios/fused-equivalence/changes.md",
		]) {
			assert.equal(eqSkipReason(path), null, path);
		}
	});

	it("skips EQ only when every path is a change record, a repository document, a test or an unreached package", () => {
		const skipped = [
			"changes/unreleased/9311.md",
			"packages/ai/src/changes.md",
			"README.md",
			"CONTRIBUTING.md",
			"docs/plan.md",
			"specs/relay.md",
			"packages/coding-agent/test/suite/rpc-release-session-delivery.test.ts",
			"packages/coding-agent/test/suite/prompt-presets-native-baseline.json",
			"packages/session-backends/sqlite-bun/test/store.test.ts",
			"scripts/ci-prompt-eq-scope.test.mjs",
			"packages/server/src/index.ts",
			"packages/evals/src/run.ts",
			"packages/session-backends/sqlite-node/src/index.ts",
		];
		for (const path of skipped) assert.notEqual(eqSkipReason(path), null, path);
		assert.equal(selectEqCases(skipped), "");
		assert.equal(select(`${skipped.join("\n")}\n`), "cases=\n");
		assert.equal(select(""), "cases=\n");
	});

	it("runs every case for each bundled SKILL.md and context file, which a system prompt loads", () => {
		const promptFiles = ["packages/coding-agent/src", "packages/senpi-codemode/src"]
			.flatMap(filesUnder)
			.filter((path) => /(?:^|\/)(?:SKILL|AGENTS|CLAUDE)\.md$/.test(path));
		assert.ok(promptFiles.includes("packages/senpi-codemode/src/skill/bun/SKILL.md"));
		for (const path of promptFiles) assert.equal(eqSkipReason(path), null, path);
	});

	it("skips only packages outside coding-agent's runtime closure that the EQ harness never names", () => {
		const { closure, manifests } = codingAgentClosure();
		assert.ok(closure.has("packages/ai") && closure.has("packages/senpi-codemode"));
		const harness = filesUnder(".agents/skills/senpi-qa")
			.filter((path) => /\.(?:[cm]?[jt]s|json)$/.test(path) && !path.includes("/golden"))
			.map((path) => readFileSync(join(repoRoot, path), "utf8"))
			.join("\n");
		for (const prefix of EQ_UNREACHED_PACKAGES) {
			const inside = [...manifests.keys()].filter((dir) => `${dir}/`.startsWith(prefix));
			assert.ok(inside.length > 0, `${prefix} holds a workspace package`);
			for (const dir of inside) {
				assert.ok(!closure.has(dir), `${dir} is in coding-agent's runtime closure`);
				assert.ok(!harness.includes(manifests.get(dir).name), `the EQ harness names ${manifests.get(dir).name}`);
			}
		}
	});
});

// senpi#9070: a get_protocol_info capability landed with its list test unchanged, because the shards never ran on the
// pull request.
describe("coding-agent shard selection (senpi#9070)", () => {
	it("selects the shards for any path under packages/coding-agent, source, test or doc", () => {
		for (const path of [
			"packages/coding-agent/src/core/retry-fallback/session-reasons.ts",
			"packages/coding-agent/test/suite/rpc-multi-session-protocol-info.test.ts",
			"packages/coding-agent/docs/rpc.md",
		]) {
			assert.equal(touchesCodingAgent([path]), true, path);
			assert.equal(
				selectOutputs(`${path}\n`),
				path.includes("/test/") ? "cases=\ncoding_agent=true\nbundled_shell=false\nfull_ci=false\n" : "cases=*\ncoding_agent=true\nbundled_shell=false\nfull_ci=false\n",
				path,
			);
		}
	});

	it("names exactly the other packages in coding-agent's runtime closure", () => {
		const others = [...codingAgentClosure().closure].filter((dir) => dir !== "packages/coding-agent").map((dir) => `${dir}/`);
		assert.deepEqual([...CODING_AGENT_RUNTIME_PACKAGES].sort(), others.sort());
	});

	it("selects the shards, not the full matrix, for the source of a package coding-agent loads, alone or mixed", () => {
		const sources = [...CODING_AGENT_RUNTIME_PACKAGES.map((prefix) => `${prefix}src/index.ts`),
			"packages/ai/package.json", "packages/tui/brand-new.bin", "packages/senpi-codemode/src/skill/bun/SKILL.md"];
		for (const path of sources) {
			assert.equal(selectOutputs(`docs/plan.md\0${path}\0packages/ai/test/a.test.ts\0`), "cases=*\ncoding_agent=true\nbundled_shell=false\nfull_ci=false\n", path);
		}
	});

	it("leaves the shards to the main run for tests and documents of those packages and for anything outside them", () => {
		const paths = ["packages/ai/test/a.ts", "packages/tui/src/a.test.ts", "packages/ai/README.md", "packages/agent/docs/a.json",
			"packages/ai/src/changes.md", "packages/server/src/index.ts", "packages/coding-agent-extras/a.ts", "newdir/file.txt"];
		for (const path of paths) assert.equal(touchesCodingAgent([path]), false, path);
		assert.equal(selectOutputs(`${paths.join("\n")}\n`), "cases=*\ncoding_agent=false\nbundled_shell=false\nfull_ci=false\n");
		assert.equal(selectOutputs(""), "cases=\ncoding_agent=false\nbundled_shell=false\nfull_ci=false\n");
	});

	it("requires the full matrix for a lockfile or an install input, not for an island's or an example's lockfile", () => {
		for (const path of [".npmrc", "Cargo.lock", "bun.lock", "package-lock.json", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
			"packages/coding-agent/install-lock/package-lock.json"]) {
			assert.match(selectOutputs(`docs/plan.md\0${path}\0`), /full_ci=true\n$/, path);
		}
		const others = [".agents/skills/senpi-qa/package-lock.json", "packages/coding-agent/examples/extensions/sandbox/package-lock.json"];
		assert.match(selectOutputs(others.join("\n")), /full_ci=false\n$/);
	});

	// The selector's own output goes to the verifier as ci.yml passes it: `full_ci` sets both `full` and `heavy`.
	it("makes the fan-in refuse every job a lockfile or a shared package selected but the run skipped", () => {
		const refused = (path, jobs) => {
			const { cases, coding_agent, full_ci } = Object.fromEntries(selectOutputs(path).trim().split("\n").map((line) => line.split("=")));
			const needs = Object.fromEntries(jobs.map((name) => [name, { result: "skipped" }]));
			return verifyNeeds(needs, full_ci, full_ci, cases, coding_agent).map((error) => error.split(" ")[0]);
		};
		const all = [...PLATFORM_JOBS, ...HEAVY_JOBS];
		assert.deepEqual(refused("package-lock.json", all), all);
		assert.deepEqual(refused("packages/ai/src/index.ts", all), ["build-coding-agent", "test-coding-agent", "test-workspaces", "fused-equivalence"]);
		assert.deepEqual(refused("packages/ai/test/a.test.ts", all), []);
	});

	it("requires the full matrix for workflow or scope changes, including mixed and unusual paths", () => {
		for (const path of [".github/workflows/ci.yml", ".github/workflows/sub/한글\nfile", "scripts/ci-platform-scope.mjs", "scripts/ci-new-scope.mjs"]) {
			assert.equal(selectOutputs(`packages/coding-agent/docs/rpc.md\0${path}\0`), "cases=*\ncoding_agent=true\nbundled_shell=false\nfull_ci=true\n");
		}
		assert.match(selectOutputs(".github/workflows-old/a.yml\nscripts/ci-new-scope.test.mjs\n"), /full_ci=false\n$/);
		assert.equal(jobs["prompt-eq-scope"].outputs.full_ci, "${{ steps.select.outputs.full_ci }}");
	});

	it("runs the shard build on such a pull request and makes the fan-in refuse skipped shards", () => {
		assert.equal(jobs["prompt-eq-scope"].outputs.coding_agent, "${{ steps.select.outputs.coding_agent }}");
		const verify = jobs["check-and-test"].steps.find((step) => step.run?.includes("ci-platform-scope.mjs verify"));
		assert.match(verify.run, /--coding-agent "\$\{\{ needs\.prompt-eq-scope\.outputs\.coding_agent \}\}"/);
	});
});

// senpi#9103: the bundled Windows shell runs only on Windows, so a change to it has to select that proof itself.
describe("bundled Windows shell selection (senpi#9103)", () => {
	const selected = (stdin, options) => selectOutputs(stdin, options).match(/^bundled_shell=(.*)$/m)?.[1];

	it("selects the proof for each kind of path that decides which shell runs", () => {
		for (const path of [
			"native/shell/pin.json",
			"native/shell/packages/win32-x64/package.json",
			"packages/coding-agent/package.json",
			"packages/coding-agent/install-lock/package.json",
			"packages/agent/src/harness/env/windows-bash.ts",
			"packages/agent/src/harness/env/shell-config.ts",
			"packages/coding-agent/src/utils/shell.ts",
			"packages/coding-agent/src/core/resolve-config-command.ts",
			"packages/senpi-codemode/src/extension/kernel-path-env.ts",
			"packages/coding-agent/test/suite/regressions/9094-bundled-shell-windows.test.ts",
			"scripts/vitest-executed-count.mjs",
			"scripts/shell-pack.mjs",
			"scripts/shell-pin.mjs",
			"scripts/generate-senpi-shell-platform-lock.mjs",
			"scripts/stage-bundled-shell.mjs",
			"scripts/shell-artifact-verify.mjs",
		]) {
			assert.equal(selected(`README.md\0${path}\0`), "true", path);
		}
	});

	it("leaves the proof out for a path that cannot change the shell", () => {
		for (const path of [
			"packages/ai/src/index.ts",
			"packages/coding-agent/src/core/agent-session.ts",
			"packages/coding-agent/src/utils/shell.ts.md",
			"packages/pty/package.json",
			"native/shell-notes.md",
			"scripts/shell-notices-check.mjs",
			"changes/unreleased/9426.md",
		]) {
			assert.equal(selected(`${path}\0`), "false", path);
		}
	});

	// A renamed file would leave its old name in the list and drop out of the selection without a word.
	it("names only paths that exist", () => {
		for (const path of [...BUNDLED_SHELL_PATHS, ...BUNDLED_SHELL_LOCKFILES]) assert.ok(existsSync(join(repoRoot, path)), path);
	});

	it("covers every module the resolver loads, so splitting it cannot take a part out of the selection", () => {
		const pending = ["packages/coding-agent/src/utils/windows-bash-shell.ts", "packages/agent/src/harness/env/windows-bash.ts"];
		const loaded = new Set();
		while (pending.length > 0) {
			const path = pending.pop();
			if (loaded.has(path)) continue;
			loaded.add(path);
			const source = readFileSync(join(repoRoot, path), "utf8");
			for (const [, target] of source.matchAll(/^(?:import|export)(?! type)[^;]*? from "(\.[^"]+)";/gm)) pending.push(join(dirname(path), target));
		}
		assert.ok(loaded.has("packages/coding-agent/src/utils/bundled-shell-pin.generated.ts"));
		for (const path of loaded) assert.equal(selected(`${path}\0`), "true", path);
	});

	describe("a lockfile change", () => {
		const npmLock = ({ version = "1.0.0", integrity = "sha512-a", other = "1.0.0" } = {}) => `${JSON.stringify({
			packages: {
				"node_modules/@code-yeongyu/senpi-shell-win32-x64": { version, integrity, os: ["win32"] },
				"node_modules/other": { version: other, integrity: `sha512-${other}` },
			},
		}, null, "\t")}\n`;
		const bunLock = ({ integrity = "sha512-a", other = "1.0.0" } = {}) => `{
  "packages": {
    "@code-yeongyu/senpi-shell-win32-x64": ["@code-yeongyu/senpi-shell-win32-x64@1.0.0", "", { "os": "win32" }, "${integrity}"],

    "other": ["other@${other}", "", {}, "sha512-${other}"],
  }
}
`;

		/** The selection for a commit that takes one lockfile from `before` to `after`; null is an absent file. */
		function selectedForLock(path, before, after) {
			const cwd = mkdtempSync(join(tmpdir(), "ci-shell-lock-"));
			const git = (...args) => {
				const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
				assert.equal(run.status, 0, run.stderr);
			};
			try {
				git("init", "-q");
				mkdirSync(dirname(join(cwd, path)), { recursive: true });
				for (const text of [before, after]) {
					if (text === null) rmSync(join(cwd, path), { force: true });
					else writeFileSync(join(cwd, path), text);
					git("add", "-A");
					git("commit", "-q", "--allow-empty", "-m", "lock");
				}
				return selected(`${path}\0`, { args: ["--base", "HEAD^1"], cwd });
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		}

		it("selects the proof only when an entry of a shell package changed", () => {
			for (const path of ["package-lock.json", "bun.lock", "packages/coding-agent/install-lock/package-lock.json"]) {
				const lock = path === "bun.lock" ? bunLock : npmLock;
				assert.equal(selectedForLock(path, lock(), lock({ other: "2.0.0" })), "false", path);
				// The changed line does not name the package in an npm lock, so a search of the changed lines would miss it.
				assert.equal(selectedForLock(path, lock(), lock({ integrity: "sha512-b" })), "true", path);
			}
			assert.equal(selectedForLock("package-lock.json", npmLock(), npmLock({ version: "1.0.1" })), "true");
		});

		it("selects the proof when the entries cannot be compared", () => {
			assert.equal(selectedForLock("bun.lock", "{}\n", "{ }\n"), "true", "no shell entry on either side");
			assert.equal(selectedForLock("bun.lock", bunLock(), null), "true", "deleted");
			assert.equal(selectedForLock("bun.lock", null, bunLock()), "true", "added");
			assert.equal(selected("package-lock.json\0"), "true", "no base to compare with");
		});
	});

	it("runs the proof when the full set runs or the diff selects it, and when the output is missing", () => {
		const { if: condition, needs } = jobs["bundled-shell-windows"];
		assert.deepEqual(needs, ["platform-scope", "prompt-eq-scope"]);
		const runs = (full, outputs) =>
			isTruthy(evaluateExpression(condition, { needs: { "platform-scope": { outputs: { full } }, "prompt-eq-scope": { outputs } } }));
		assert.equal(runs("false", { bundled_shell: "false" }), false);
		assert.equal(runs("false", { bundled_shell: "true" }), true);
		assert.equal(runs("true", { bundled_shell: "false" }), true);
		assert.equal(runs("false", { bundled_shell: "" }), true);
		assert.equal(runs("false", {}), true);
	});

	it("passes the selection from the diff to the job and to the fan-in", () => {
		assert.equal(jobs["prompt-eq-scope"].outputs.bundled_shell, "${{ steps.select.outputs.bundled_shell }}");
		const step = jobs["prompt-eq-scope"].steps.find((candidate) => candidate.id === "select");
		assert.match(step.run, /-z HEAD\^1 HEAD \| node scripts\/ci-prompt-eq-scope\.mjs select --base HEAD\^1$/m);
		const verify = jobs["check-and-test"].steps.find((candidate) => candidate.run?.includes("ci-platform-scope.mjs verify"));
		assert.match(verify.run, /--bundled-shell "\$\{\{ needs\.prompt-eq-scope\.outputs\.bundled_shell \}\}"/);
	});
});

describe("ci.yml wiring of the prompt EQ cases", () => {
	it("selects from the pull request merge commit's diff, outside the platform scope", () => {
		const scope = jobs["prompt-eq-scope"];
		assert.equal(scope.outputs.cases, "${{ steps.select.outputs.cases }}");
		const checkout = scope.steps.find((step) => String(step.uses).startsWith("actions/checkout@"));
		assert.equal(checkout.with["fetch-depth"], 2);
		const step = scope.steps.find((candidate) => candidate.id === "select");
		assert.match(step.run, /git diff --no-renames --name-only -z HEAD\^1 HEAD \| node scripts\/ci-prompt-eq-scope\.mjs select/);
	});

	it("runs the selected cases on a pull request and every case on a heavy run", () => {
		const eq = jobs["fused-equivalence"];
		assert.deepEqual(eq.needs, ["platform-scope", "prompt-eq-scope"]);
		assert.equal(eq.if, "needs.platform-scope.outputs.heavy == 'true' || needs.prompt-eq-scope.outputs.cases != ''");
		assert.equal(
			eq.env.EQ_CASES,
			"${{ needs.platform-scope.outputs.heavy != 'true' && needs.prompt-eq-scope.outputs.cases != '*' && needs.prompt-eq-scope.outputs.cases || '' }}",
		);
		const compare = eq.steps.find((step) => step.run?.includes("fused-equivalence-qa.mjs --compare"));
		assert.match(compare.run, /\$\{EQ_CASES:\+--cases "\$EQ_CASES"\}/);
	});

	it("makes the fan-in refuse a skipped EQ run once cases were selected", () => {
		const fanIn = jobs["check-and-test"];
		assert.ok(fanIn.needs.includes("prompt-eq-scope"));
		const verify = fanIn.steps.find((step) => step.run?.includes("ci-platform-scope.mjs verify"));
		assert.match(verify.run, /--eq-cases "\$\{\{ needs\.prompt-eq-scope\.outputs\.cases \}\}"/);
	});
});
