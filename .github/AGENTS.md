# .github/

CI, release, and issue automation for the senpi fork, plus the committed agent guidance
the merge/release workflows execute. Score 12: 25 files, distinct automation domain —
prescriptive rules here are load-bearing for agents running in Actions.

## STRUCTURE

```text
workflows/     29 workflows, grouped by purpose:
               ci.yml + ci-pr.yml + ci-checkpoint.yml (required CI and pull-request wrapper),
               build-binaries.yml + native-prebuilds.yml + pty-prebuild-refresh.yml +
               session-worker-compile.yml + read-summary-binary-parity.yml (native/runtime),
               publish-npm.yml + npm-dist-tag.yml + publish-model-catalog.yml +
               model-catalog-refresh.yml + opengateway-catalog-refresh.yml +
               registry-packages-published.yml + releasability.yml (release/catalog),
               shell-prebuild.yml + shell-conformance.yml + shell-notices.yml +
               shell-pin-verify.yml + shell-e2e.yml (bundled Windows shell),
               changelog-gate.yml + verify-package-managers.yml + npm-audit.yml (gates),
               review-evidence.yml + perf-trend.yml (review/measurement),
               issue-analysis.yml + issue-triage-labels.yml + remove-inprogress-on-close.yml +
               auto-revert.yml (issue and recovery automation)
agent/         Merge/release agent drivers, /cl command, committed skills
ISSUE_TEMPLATE/ bug.yml, contribution.yml, package-report.yml
upstream.json  Accepted upstream baseline recorded by merges (read by scripts)
```

## WHERE TO LOOK

| Task | Path |
|---|---|
| CI parity for local checks | `workflows/ci.yml` and `workflows/ci-pr.yml` (Node 24, `npm ci --ignore-scripts`, Bun 1.5.0 in Bun jobs, fan-in job named exactly `Check and test`) |
| npm publish path | `workflows/publish-npm.yml` (the ONLY publisher; triggered after release tag). Its shell mode publishes `@code-yeongyu/senpi-shell-win32-x64` and `-arm64`: dispatch on `main` with only `shell_run_id` set to a green `shell-prebuild.yml` run on `main`, first with `dry_run`. `shell-release` publishes; `shell-verify` waits for npm's scan, and re-running it alone resumes a pending version |
| Bundled Windows shell pin | `workflows/shell-pin-verify.yml` (`pin-verify`: `scripts/shell-pin.mjs --check`, then npm's bytes against `published` in `native/shell/pin.json`; a promotion never merges while it is red or missing). It also runs when senpi's `package.json` or a lockfile changes, and checks the lock entries and the staged tree |
| Bundled Windows shell installs | `workflows/shell-e2e.yml` (`scripts/shell-install-matrix.mjs`: npm, bun and pnpm install senpi and upgrade the shell beside a running one, x64 and arm64; push to `main` or dispatch, never a pull request; skipped while the pin publishes nothing) |
| Roll back or move an npm dist-tag | `workflows/npm-dist-tag.yml` (`scripts/npm-dist-tag.mjs`; `latest` needs confirm, reason, main, admin/maintain; writes use the `NPM_TOKEN` secret) |
| Binary/native builds | `workflows/build-binaries.yml`, `workflows/native-prebuilds.yml`, `workflows/pty-prebuild-refresh.yml`, `workflows/session-worker-compile.yml`, `workflows/read-summary-binary-parity.yml` |
| PR changelog gate | `workflows/changelog-gate.yml` (drives `scripts/check-pr-changelog.mjs`) |
| macOS/Windows coverage | The CI event decides the set (`scripts/ci-platform-scope.mjs`): a pull request runs the light Linux checks; a push to `main`, a release call or a dispatch runs the full set with the macOS/Windows legs. No label changes it. A newer push replaces a main run still queued (senpi#7910), so a red run covers every commit since the last green one. |
| Red `main` after a merge | `workflows/auto-revert.yml` (`scripts/auto-revert.mjs`): a failed `CI` push run on `main` opens one revert PR of the culprit merge (the only PR merge since the last green run, else the newest), comments on the original PR and auto-merges the revert when its CI is green. It never reverts a revert and never opens a second revert for the same merge. |
| Merge agent procedure | `agent/README.md`, `agent/merge-driver.md`, `agent/skills/merge-upstream/` |
| Release audit agent | `agent/release-driver.md`, `agent/skills/release-publish/` |
| Changelog audit command | `agent/commands/cl.md` |

## CONVENTIONS

- GitHub Actions are pinned by full commit SHA (for example, `actions/checkout@3d3c42e5...`); never reference floating tags. `session-worker-compile.yml` must follow this rule for checkout, Node, and Bun setup.
- Workflows generally install with `npm ci --ignore-scripts` and run root scripts through npm (`npm run check`, `npm run build`, `npm run test:scripts`); the `test-scripts` job also runs `bun run test:scripts` under Bun 1.5.0, and workspace suites run through `scripts/run-workspaces.mjs`. `read-summary-binary-parity.yml` and selected package jobs invoke Bun directly. `issue-analysis.yml` is an intentional compatibility exception: its isolated analysis checkout uses Node 22 and npm only. Do not generalize the Node 24/Bun 1.5.0 CI statement to every workflow.
- The release driver emits a final stdout status line: `RELEASE_DECISION: RELEASE | SKIP | FAILED`.
  The merge agent emits `MERGE_RESULT: CLEAN_PR_READY | NO_RELEASE_NEEDED | CONFLICTS | QA_FAILED | AGENT_FAILED`.
- Release runs only after the upstream PR is merge-committed into `main`, a fresh `/cl`
  audit passes on that tip, and `scripts/upstream-release-worthy.mjs` finds package entries
  in `[Unreleased]` or pending fragments (a read-only compile preview).

## FULL RUNS WITHOUT HOSTED DISPATCH (senpi#8348)

The hosted runner pool is shared with other repositories and is full most of the day. In one measured day, `CI`
dispatched on pull-request branches that already had PR CI was 43% of this repository's runner minutes and 38% of the
waiting queue, so a pull request's own CI waited a median 18 min (p90 59 min). A lane that wants more than PR CI runs it
off the hosted pool:

- **Linux legs (full EQ, Node smoke, the whole suite, static checks):** run them at the exact head on E2B, one sandbox
  per shard, deleted after the run, with the unibox `whole-run.ts` script (from the unibox agent skill; the commit
  is fetched with your own git access and the boxes get no credential). The EQ shard below is the CI
  `Fused equivalence` job's own commands; E29 reports `SKIPPED(host-capability)` there unless the box has QEMU and a
  gondolin image store:

  ```bash
  bun ~/.agents/skills/unibox/scripts/whole-run.ts --repo code-yeongyu/senpi --ref "$(git rev-parse HEAD)" \
    --shard "eq=bun run build && node .agents/skills/senpi-qa/scripts/scenarios/fused-equivalence-qa.mjs --compare --placement fused --evidence eq-box && node .agents/skills/senpi-qa/scripts/scenarios/node-smoke-qa.mjs --compare --runtimes node,bun --evidence node-smoke"
  ```

  Every further Linux leg is one more `--shard <name>=<command>` carrying that `ci.yml` job's own commands; the box
  runs `bun install --frozen-lockfile` before each shard (its bun may be newer than CI's pinned 1.5.0). Exit 0 means
  every shard passed; 1 a shard failed; 78 the run was refused before any box started (read its line).
  The same EQ command runs on any Linux machine of your own; the harness builds its own sandbox and fake model server
  (`.agents/skills/senpi-qa`).
- **macOS and Windows legs:** do not dispatch them for a pull request. They run on the push to `main` after the merge,
  and `auto-revert.yml` reverts the culprit when that run is red. A platform-specific change is checked on a machine of
  that platform with the job's own commands.
- **A rerun of a red hosted job:** rerun only the failed jobs of the PR's own run (`gh run rerun <id> --failed`), never a
  new dispatch of the whole workflow.

A `workflow_dispatch` of `CI` on a branch other than `main` is for diagnosing CI itself. A newer dispatch on the same
branch cancels the older one (senpi#8348).

## ANTI-PATTERNS

- NEVER rebase, force-push, or rewrite history; never bypass hooks (`--no-verify`).
- NEVER publish npm packages from the binary workflow — npm publishing belongs to `publish-npm.yml` only.
- NEVER edit already-released changelog sections; released sections are immutable.
- NEVER rerun a release after a tag exists; verify npm versions after a PUT 404 before
  retrying or declaring failure.
- Credentials stay local to the runner; never copy them into reports, PRs, or committed files.

---
Reviewed: 2026-12-20 | Commit `d8a610b243`
