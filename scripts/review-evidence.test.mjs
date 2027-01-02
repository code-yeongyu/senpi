#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { evaluateModels } from "./ci/review-evidence.mjs";

const runner = fileURLToPath(new URL("./ci/review-evidence.mjs", import.meta.url));

function review(models, ...args) {
  const dir = mkdtempSync(join(tmpdir(), "review-evidence-"));
  const manifest = join(dir, "manifest.json");
  const json = join(dir, "report.json");
  const md = join(dir, "report.md");
  try {
    if (models) writeFileSync(manifest, JSON.stringify({ version: 1, models }));
    const result = spawnSync(
      "node",
      [
        runner,
        "--event",
        "pull_request",
        "--manifest",
        manifest,
        "--out-json",
        json,
        "--out-md",
        md,
        ...args,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
      },
    );
    assert.ifError(result.error);
    return {
      status: result.status,
      log: result.stdout,
      report: JSON.parse(readFileSync(json, "utf8")),
      card: readFileSync(md, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// #9113: missing specs make selection observable without installing the checker.
const broken = ["first", "second"].map((id) => ({ id, spec: `${id}.missing.tla.ts`, watch: [] }));

for (const base of ["missing-review-evidence-base", "HEAD"]) {
  test(`a PR with base ${base} and no selected paths checks the full manifest`, () => {
    const { status, report } = review(broken, "--base", base, "--head", "HEAD");
    assert.equal(report.tla.scope, "all");
    assert.deepEqual(
      report.tla.models.map((m) => m.error),
      ["Spec file not found: first.missing.tla.ts", "Spec file not found: second.missing.tla.ts"],
    );
    assert.equal(status, 1);
  });
}

for (const models of [undefined, []]) {
  test(`a ${models ? "registered but empty" : "missing"} manifest fails even in advisory mode`, () => {
    const { status, report, card } = review(models, "--all", "--advisory");
    assert.equal(status, 1);
    assert.equal(report.overallStatus, "fail");
    assert.match(card, /TLA-ts Formal Check \| FAIL/);
  });
}

// #9284: a model that reaches no state checks nothing, even when TLA-ts reports success.
test(
  "an executed model with zero distinct states fails the review",
  { skip: !process.env.TLA_PACKAGE_PATH && "needs the real checker in TLA_PACKAGE_PATH" },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "review-zero-state-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const counter = "let n = 0\nexport function step() {\n  if (n < 2) n++\n}\nexport const bounded = () => n <= 2\n";
    const model = (id, source) => {
      const spec = join(dir, `${id}.tla.ts`);
      writeFileSync(spec, source);
      return { id, spec, watch: [] };
    };
    const { status, report } = review(
      [
        model("explored", counter),
        model("vacuous", `${counter}/** @constraint */\nexport const never = () => false\n`),
      ],
      "--all",
    );
    const [explored, vacuous] = report.tla.models;
    assert.equal(explored.status, "pass", explored.error);
    assert.equal(explored.distinctStates, 3);
    assert.equal(vacuous.distinctStates, 0);
    assert.equal(vacuous.status, "error");
    assert.match(vacuous.error, /0 distinct states/);
    assert.equal(report.tla.errors, 1);
    assert.equal(report.overallStatus, "fail");
    assert.equal(status, 1);
  },
);

// #9157: keep one compiler occupied while the other consumes the remaining work.
for (const [name, checker, reason] of [
  [
    "never answers",
    "export const compile = () => new Promise(() => setInterval(() => {}, 1000));",
    "no result within the limit of 0.5 s",
  ],
  [
    "fails",
    'export const compile = () => { process.stderr.write("the checker says why\\n"); process.exit(3); };',
    "the checker says why",
  ],
]) {
  test(`the log names a model whose checker ${name}, and the reason`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "review-checker-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const checkerPath = join(dir, "checker.mjs");
    writeFileSync(checkerPath, checker);
    writeFileSync(join(dir, "slow.tla.ts"), "");
    // Only the checker that never answers may meet the limit; the other one has to start and speak first.
    const limit = name === "never answers" ? "500" : "20000";
    const { status, report, log } = review(
      [{ id: "slow", spec: join(dir, "slow.tla.ts"), watch: [] }],
      "--all",
      "--tla-module",
      checkerPath,
      "--model-time-limit-ms",
      limit,
    );
    assert.equal(status, 1);
    assert.equal(report.tla.models[0].error, reason);
    assert.ok(log.split("\n").includes(`review-evidence: slow: ${reason}`), log);
  });
}

test("push checks refill two slots without reordering or losing results", async () => {
  const first = Promise.withResolvers();
  const last = Promise.withResolvers();
  const started = [];
  const statuses = ["pass", "error", "violation", "skipped", "pass"];
  const results = evaluateModels(statuses, async (status, index) => {
    started.push(index);
    if (index === 0) await first.promise;
    if (index === statuses.length - 1) last.resolve();
    return { index, status };
  });

  assert.deepEqual(started, [0, 1]);
  await last.promise;
  assert.deepEqual(started, [0, 1, 2, 3, 4]);
  first.resolve();
  assert.deepEqual(
    await results,
    statuses.map((status, index) => ({ index, status })),
  );
});

// A second match prevents the all-model fallback from hiding a missing owner.
function reviewOwners(paths) {
  const cwd = mkdtempSync(join(tmpdir(), "review-owners-"));
  const git = (...args) => execFileSync("git", args, { cwd });
  const commit = () =>
    git(
      "-c", "user.name=Fixture", "-c", "user.email=test@example.org",
      "commit", "--no-gpg-sign", "--allow-empty", "-qm", "fixture",
    );
  try {
    git("init", "-q");
    commit();
    for (const path of ["packages/coding-agent/src/core/compaction/overflow-retry.ts", ...paths]) {
      const file = join(cwd, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "changed");
    }
    git("add", ".");
    commit();
    const manifest = new URL("../specs/tla/manifest.json", import.meta.url);
    const { models } = JSON.parse(readFileSync(manifest, "utf8"));
    const { report } = review(models, "--cwd", cwd, "--base", "HEAD^", "--head", "HEAD");
    assert.equal(report.tla.scope, "changed");
    return Object.fromEntries(
      report.tla.models.filter((model) => model.drift).map((model) => [model.id, model.matchedFiles]),
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

// #9160: park/resume and file checkpoints are part of restore, not just registry changes.
test("mixed changes select monitor restore for every park and checkpoint owner", () => {
  const paths = ["extension-state", "extension", "monitor-file-watch", "terminal-manifest"].map(
    (name) => `packages/coding-agent/src/core/extensions/builtin/terminal/${name}.ts`,
  );
  assert.deepEqual(reviewOwners(paths), {
    "prune-prefix": ["packages/coding-agent/src/core/compaction/overflow-retry.ts"],
    "monitor-restore-combined": paths,
  });
});

// #9161: replacing the transport affects reconnect even when catalog checks also run.
test("mixed changes select MCP reconnect for service, lease and startup owners", () => {
  const paths = ["service", "shared-lease", "startup-race"].map(
    (name) => `packages/coding-agent/src/core/extensions/builtin/mcp/${name}.ts`,
  );
  assert.deepEqual(reviewOwners(paths), {
    "prune-prefix": ["packages/coding-agent/src/core/compaction/overflow-retry.ts"],
    "mcp-reconnect-combined": paths,
    "mcp-catalog-combined": [paths[0], paths[2]],
  });
});

// #9221, #9237: prediction, fallback selection, visible waits and idle precedence have different owners.
test("mixed changes select lifecycle retry without losing queue admission", () => {
  const paths = ["agent-session", "retry-fallback/controller", "retry-wait", "session-lifecycle-reducer"].map(
    (name) => `packages/coding-agent/src/core/${name}.ts`,
  );
  assert.deepEqual(reviewOwners(paths), {
    "prune-prefix": ["packages/coding-agent/src/core/compaction/overflow-retry.ts"],
    "queue-admission": [paths[0]],
    "queued-input-record": [paths[0]],
    "rpc-wake-queued-prompt": [paths[0]],
    "session-reload": [paths[0]],
    "lifecycle-retry": paths,
    "turn-start-open-circuit": [paths[0], paths[1]],
    "same-model-wait-budget": [paths[0]],
    "compaction-designated-chain": [paths[0]],
		"cache-warm-precompact": [paths[0]],
    "session-order": [paths[0]],
    "longsession-compaction-retry-rpc": [paths[0], paths[1]],
    "longsession-memory-and-rpc-liveness": [paths[0], paths[1]],
  });
});

// #9222: both RPC Stop paths reserve and release the person's queued input.
test("mixed changes select queue admission, long-session liveness and stdout ordering for the RPC handler", () => {
  const rpc = "packages/coding-agent/src/modes/rpc/connection-handler.ts";
  assert.deepEqual(reviewOwners([rpc]), {
    "prune-prefix": ["packages/coding-agent/src/core/compaction/overflow-retry.ts"],
    "queue-admission": [rpc],
    "longsession-memory-and-rpc-liveness": [rpc],
    "rpc-stdout-deltas": [rpc],
  });
});

// #4999, #7966, #8168: long-session memory release, MCP AbortSignal isolation and zero-rehydration get_state share RPC owners.
test("mixed changes select long-session memory and RPC liveness for memory, MCP and RPC owners", () => {
  const paths = [
    "packages/coding-agent/src/core/compaction/compaction.ts",
    "packages/coding-agent/src/core/extensions/builtin/mcp/modern/request.ts",
    "packages/coding-agent/src/core/extensions/builtin/mcp/request-origin.ts",
    "packages/coding-agent/src/core/extensions/builtin/mcp/tool-client.ts",
    "packages/coding-agent/src/core/session-resident-store.ts",
    "packages/coding-agent/src/modes/rpc/host-observers.ts",
    "packages/coding-agent/src/modes/rpc/rpc-session-state.ts",
    "packages/coding-agent/src/modes/rpc/session-registry.ts",
    "packages/coding-agent/src/modes/rpc/session-teardown.ts",
  ];
  assert.deepEqual(reviewOwners(paths), {
    "prune-prefix": ["packages/coding-agent/src/core/compaction/overflow-retry.ts"],
    "message-facts": ["packages/coding-agent/src/core/session-resident-store.ts"],
    "longsession-memory-and-rpc-liveness": paths,
  });
});
