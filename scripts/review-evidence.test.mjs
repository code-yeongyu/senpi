#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
