# .github/

CI, release, and issue automation for the senpi fork, plus the committed agent guidance
that the merge and release agents execute.

## STRUCTURE

```text
workflows/     Grouped by purpose:
               ci.yml + ci-pr.yml (required CI and its pull-request wrapper),
               ci-checkpoint.yml (dispatches ci.yml when the main head has no run),
               build-binaries.yml + native-prebuilds.yml + pty-prebuild-refresh.yml +
               read-summary-binary-parity.yml (native/runtime),
               publish-npm.yml + npm-dist-tag.yml + publish-model-catalog.yml +
               model-catalog-refresh.yml + opengateway-catalog-refresh.yml +
               registry-packages-published.yml (release/catalog),
               shell-prebuild.yml + shell-conformance.yml + shell-notices.yml +
               shell-pin-verify.yml + shell-e2e.yml (bundled Windows shell),
               changelog-gate.yml + verify-package-managers.yml + npm-audit.yml (gates),
               review-evidence.yml (review),
               issue-analysis.yml + issue-triage-labels.yml + remove-inprogress-on-close.yml +
               auto-revert.yml (issue and recovery automation)
actions/       Local composite actions for the CI npm tree and system packages
agent/         Merge/release agent drivers, /cl command, committed skills
ISSUE_TEMPLATE/ bug.yml, contribution.yml, package-report.yml
upstream.json  Accepted upstream baseline recorded by merges (read by scripts)
```

## WHERE TO LOOK

| Task | Path |
|---|---|
| CI parity for local checks | `workflows/ci.yml` and `workflows/ci-pr.yml` (Node 24, Bun 1.5.0 in Bun jobs, fan-in job named exactly `Check and test`) |
| npm publish path | `workflows/publish-npm.yml` (the ONLY publisher). `build-binaries.yml` dispatches its `publish-only` mode after building the release tag. Its shell mode publishes `@code-yeongyu/senpi-shell-win32-x64` and `-arm64`: dispatch on `main` with only `shell_run_id` set to a green `shell-prebuild.yml` run on `main`, first with `dry_run`. `shell-release` publishes, `shell-wait` waits for npm’s scan and `shell-verify` checks both packages on GitHub-hosted Ubuntu |
| Bundled Windows shell pin | `workflows/shell-pin-verify.yml` (`pin-verify`: `scripts/shell-pin.mjs --check`, then npm's bytes against `published` in `native/shell/pin.json`; a promotion never merges while it is red or missing). It also runs when senpi's `package.json` or a lockfile changes, and checks the lock entries and the staged tree |
| Bundled Windows shell installs | `workflows/shell-e2e.yml` (`scripts/shell-install-matrix.mjs`: npm, bun and pnpm install senpi and upgrade the shell beside a running one, x64 and arm64; push to `main` or dispatch, never a pull request; the input `ref` names another commit to take the packages from; skipped while the pin publishes nothing) |
| Bundled Windows shell end to end | `workflows/ci.yml`, job `bundled-shell-windows` (checks `Bundled shell (Windows x64)` and `Bundled shell (Windows arm64)`): runs `packages/coding-agent/test/suite/regressions/9094-bundled-shell-windows.test.ts` against the packages `npm ci` installs; `scripts/vitest-executed-count.mjs` fails the job unless all six cases ran. It runs in the full set and on a pull request that reaches the shell (`BUNDLED_SHELL_PATHS` in `scripts/ci-prompt-eq-scope.mjs`, or a shell package's entry in a lockfile), and `Check and test` then refuses a skipped or failed run. Add a new resolver or packaging file to that list |
| Roll back or move an npm dist-tag | `workflows/npm-dist-tag.yml` (`scripts/npm-dist-tag.mjs`; `latest` needs confirm, reason, main, admin/maintain; writes use the `NPM_TOKEN` secret) |
| Binary/native builds | `workflows/build-binaries.yml`, `workflows/native-prebuilds.yml`, `workflows/pty-prebuild-refresh.yml`, `workflows/read-summary-binary-parity.yml` |
| PR changelog gate | `workflows/changelog-gate.yml` (drives `scripts/check-pr-changelog.mjs`) |
| macOS/Windows coverage | The CI event decides the set (`scripts/ci-platform-scope.mjs`): a pull request runs the light Linux checks; a push to `main`, a release call or a dispatch runs the full set with the macOS/Windows legs. The diff widens a pull request's set (`scripts/ci-prompt-eq-scope.mjs`): a change to a workflow, a `scripts/ci-*-scope.mjs` file, a lockfile or an install input runs the full set, a change under `packages/coding-agent` or to the source of a package it loads adds its shards and the workspace tests, a change that reaches the bundled Windows shell adds its Windows proof on x64 and arm64, and any path not proven irrelevant adds `Fused equivalence`. No label changes it. A newer push replaces a main run still queued (senpi#7910), so a red run covers every commit since the last green one. |
| Red `main` after a merge | `workflows/auto-revert.yml` (`scripts/auto-revert.mjs`): a failed `CI` push or dispatch run on `main` opens one revert PR of the culprit merge (the only PR merge since the last green run, else the newest), comments on the original PR and auto-merges the revert when its CI is green. It never reverts a revert and never opens a second revert for the same merge, and it closes an open revert PR once a fix-forward commit or a green main run supersedes it. |
| Merge agent procedure | `agent/README.md`, `agent/merge-driver.md`, `agent/skills/merge-upstream/` |
| Release audit agent | `agent/release-driver.md`, `agent/skills/release-publish/` |
| Changelog audit command | `agent/commands/cl.md` |

## CONVENTIONS

- GitHub Actions are pinned by full commit SHA (for example, `actions/checkout@3d3c42e5...`); never reference floating tags. Local `./.github/` actions and reusable workflows are the only unpinned `uses:`.
- `scripts/workflow-runner-policy.test.mjs` enforces where each job runs:
  - Ordinary CI, every pull request (including same-repository calls), forks, issues, macOS and Windows stay GitHub-hosted. No variable or dispatch input may supply a runner label.
  - Release calls `release-pool.yml` once for preflight, forced tests or registry waits. The `hosted` choice skips the probe. With `auto`, the hosted selector dispatches a permissionless probe in Build Binaries with a unique dry-run tag input. If the probe does not succeed within three minutes, the run uses GitHub-hosted Linux. A late probe has no path to release work.
  - Build every downloadable release file and checksum on GitHub-hosted runners. Build Binaries runs all six native builds from the tag commit in parallel without caches, builds standalone programs on hosted Ubuntu and forwards its run ID, each native file's SHA-256 and the requested pool to publication. Pack verifies the source workflow, repository, tag, commit and every file. Without this handoff a live publish-only run builds fresh addons itself. Only CI and rehearsals may reuse native prebuilds.
  - Keep OIDC, signing, push credentials and repository write access on hosted jobs without installs, builds or tests. Build and pack npm and bundled shell packages, stamp release commits and tags, and generate their checksums on GitHub-hosted Ubuntu without those credentials. Verify the manifest against the pack job output and every tarball before the first upload. Check package identities and registry state on every attempt. A separate read-only job waits for propagation. Then a hosted job reads each version from npm and compares its integrity with the publisher’s SHA-512 before finalization. Automatic publication shares that hosted job with finalization. After a successful upload it checks npm even if the waiter fails. Manual verification stays read-only. Retry a readback deadline with Re-run failed jobs.
  - To rehearse on a branch, dispatch `publish-npm.yml` with `publish-only=true`, `dry_run=true` and an existing release version in a separate concurrency group. Only the read-only rehearsal receives the tarballs. Live publishing still requires the matching tag, whose own workflow files apply.
- Every install passes `--ignore-scripts`: most jobs use `npm ci`, some use `bun install --frozen-lockfile`. The `Test (scripts)` job runs `test:scripts` under both npm and Bun.
- `issue-analysis.yml` is an intentional compatibility exception: its isolated analysis checkout uses Node 22 and npm only.
- The release driver emits a final stdout status line: `RELEASE_DECISION: RELEASE | SKIP | FAILED`.
  The merge agent emits `MERGE_RESULT: CLEAN_PR_READY | NO_RELEASE_NEEDED | CONFLICTS | QA_FAILED | AGENT_FAILED`.
- Release runs only after the upstream PR is merge-committed into `main`, a fresh `/cl`
  audit passes on that tip, and `scripts/upstream-release-worthy.mjs` finds package entries
  in `[Unreleased]` or pending fragments (a read-only compile preview).

## FULL RUNS WITHOUT HOSTED DISPATCH (senpi#8348)

CI capacity is shared, and dispatching `CI` on a pull-request branch that already has PR CI delays every other pull
request. A lane that wants more than PR CI runs it elsewhere:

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
- **macOS and Windows legs:** do not dispatch them for a pull request. The bundled shell proof starts by itself when the
  diff reaches the shell; the others run on the push to `main` after the merge,
  and `auto-revert.yml` reverts the culprit when that run is red. A platform-specific change is checked on a machine of
  that platform with the job's own commands.
- **A rerun of a red hosted job:** rerun only the failed jobs of the PR's own run (`gh run rerun <id> --failed`), never a
  new dispatch of the whole workflow.

A `workflow_dispatch` of `CI` on a branch other than `main` is for diagnosing CI itself. A newer dispatch on the same
branch replaces an older one that is still queued; a run that has started is not cancelled.

## ANTI-PATTERNS

- NEVER rebase, force-push, or rewrite history; never bypass hooks (`--no-verify`).
- NEVER publish npm packages from the binary workflow; npm publishing belongs to `publish-npm.yml` only.
- NEVER edit already-released changelog sections; released sections are immutable.
- NEVER rerun a release after a tag exists; verify npm versions after a PUT 404 before
  retrying or declaring failure.
- Credentials stay local to the runner; never copy them into reports, PRs, or committed files.
