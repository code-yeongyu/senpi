# scripts/

Build, validation, release, publish, lockfile, and environment tooling for the senpi monorepo.

## Script anatomy

- `devenv-setup.sh` and `devenv-setup.ps1` only locate Node and delegate to `devenv-setup.mjs`; put logic there.
- Root `bun run test:scripts` runs the colocated `*.test.mjs` files and `model-catalog-protocol.test.ts`. The other
  `*.test.ts` files here are Bun tests that CI runs by name. Shared fixtures live in `*.test-support.mjs`, outside the glob.
- Root `preinstall` runs `create-bin-stubs.mjs`.

Prefixes encode role:

| Prefix | Role |
|--------|------|
| `build-*` / `create-*` / `check-*` / `audit-*` / `generate-*` / `hydrate-*` | Build, stubs, gates, lock generation |
| `prepare-*` / `materialize-*` / `sync-*` / `copy-*` | Staging, runtime materialization, sync, sidecars |
| `release-*` / `publish-*` | Release orchestration and npm publish |

## Key entry points

- `package-manager.mjs`: shared npm/Bun/pnpm plumbing — detection (`npm_config_user_agent`, then
  the `npm_execpath` basename), pnpm-only `npm_config_*` scrubbing, execpath-aware spawning that
  forwards SIGINT/SIGTERM/SIGHUP to the child, and per-manager forwarded-argument shaping.
- `build-all.mjs`: PM-agnostic build orchestrator in dependency phases, built on `package-manager.mjs`.
- `build-coding-agent-bundle.mjs`: esbuild release bundle of the compiled coding-agent (and the
  `packages/ai` lazy loaders it reaches). `packages/coding-agent`'s `build:bundle` script runs it as
  the last step of that package's `build`, so every root build emits
  `packages/coding-agent/dist/bundle/` — the tree both `bin.pi` and `bin.senpi` resolve to and the
  npm tarball ships. Every `exports` entry loads the bundle too; the unbundled `dist/` tree is a build input
  that ships only its `.d.ts` (and the HTML export's text assets), and this directory's profiler still runs it
  from a checkout. It consumes compiled `dist/` output from
  `packages/ai` and `packages/coding-agent`, so it runs after those builds, never before them.
  `node-bundle-smoke.test.ts` rebuilds it and runs the bundled CLI under both Node and Bun.
- `run-workspaces.mjs`: root -> workspace script runner
  (`node scripts/run-workspaces.mjs [--if-present] [--workspace <name|path>]... <script> [-- <args>]`):
  resolves the root `workspaces` field, runs `<pm> run <script>` per workspace sequentially in path
  order with the invoking manager, never re-enters the root, and prints a PASS / SKIP / FAIL summary.
  `--parallel` starts every selected workspace at once; `--alongside <workspace>` runs that one workspace in
  its own lane next to the others (still sequential among themselves) when `run-workspaces-lanes.mjs` finds room
  (`os.availableParallelism()` >= 8 or `RUN_WORKSPACES_PARALLELISM`), else sequentially. The root `test` script
  runs coding-agent alongside; `test:serial` keeps the strictly sequential run.
  Every root `package.json` delegation into a workspace goes through it (`root-workspace-scripts.test.mjs`).
- `release.mjs`: CalVer release; its file header documents the flow. Preflight: on `main` at a commit `origin/main`
  reaches, clean tree (dry-run warns), valid CalVer. `--dry-run` previews every command and file write. Its test evidence
  is the release commit's green `Check and test` run (`release-ci-evidence.mjs`), not a local suite run.
- `hotfix-release.mjs`: the emergency route, which ships a published tag plus merged PRs (`.senpi/skills/release.md`, "Hotfix").
- `publish.mjs`: stages the packages named in `registry-packages.mjs`. Sources stay `private` and are copied to temporary
  public manifests under the fork scope (`@code-yeongyu/senpi-server` stays excluded). In a release, `publish-npm.yml`
  runs it with `--pack-dir` to validate and pack, and `publish-tarballs.mjs` publishes those tarballs with npm OIDC.
  The publisher validates every packed manifest and reads current registry state on every attempt. Hosted readback compares npm integrity with the publisher’s SHA-512. Provenance requires GitHub Actions (`publish-command.mjs` throws outside it).
- `local-release.mjs`: installs a packed release in a temp dir for smoke tests, without pushing tags.
- `build-binaries.sh`: mirrors `.github/workflows/build-binaries.yml` locally;
  `prepare-bun-compile-assets.mjs` + `smoke-standalone-binary.mjs` cover standalone binaries.
- Bundled Windows shell (senpi#9103; `specs/tla/shell-pin-chain.tla.ts` is the contract): `shell-pin.mjs` validates
  `native/shell/pin.json` and owns the target and file lists; `shell-release-guard.mjs` admits a shell dispatch of
  `publish-npm.yml`; `shell-pack.mjs` packs one prebuild run's artifacts; `shell-availability.mjs` waits for npm's scan
  without publishing; `shell-artifact-verify.mjs` compares npm's bytes and provenance with the pin. The two packages have their own version and stay out of `registryPackageNames`, which drives the
  lockstep release.
- Lock plumbing: root `bun run refresh-lock` runs `regenerate-bun-lock-isolated.mjs`,
  `hydrate-lock-registry-metadata.mjs` and `generate-coding-agent-install-lock.mjs` after refreshing `package-lock.json`.
  It does not run the platform-lock generators: run `generate-claude-agent-sdk-platform-lock.mjs` or
  `generate-senpi-shell-platform-lock.mjs` yourself when the dependency they lock changes. Helpers: `install-lock-*.mjs`.
- Gates: the root `check` script in `package.json` is the list of static gates. `check-pr-changelog.mjs` is not in it; the
  changelog workflow runs that one.

## Manual first publish (senpi#6636)

npm trusted publishing (`publish-npm.yml`, OIDC only) cannot do a package's first publish: the package must
exist on the registry before a trusted publisher can be attached to it. `release.mjs` (first, before any build,
suite, tag or push; `--dry-run` too) and `publish.mjs` (before staging any package) refuse while a value of
`registryPackageNames` (`registry-packages.mjs`) is unknown to the registry, through `assertRegistryPackagesKnown` in `npm-registry.mjs`;
a registry failure that is not a 404 stops them with its own error. Only the `publish.mjs` call retries such a
failure (3 attempts, a short fixed pause; a 404 is never retried), because it runs after the tag is pushed and a
failure there costs the version; `release.mjs` checks once, since a failure there costs only a re-dispatch. The `Registry packages published` workflow
runs `node scripts/npm-registry.mjs` on a PR that changes the publish set and on main. For each unknown name:

1. With an npm login that maintains the scope, publish a placeholder once: a directory holding only a
   `package.json` (`name`, `version` `0.0.0-reserve.0`, `repository`), then
   `npm publish --access public --tag reserve`. A first publish also sets `latest`, whatever `--tag` says,
   so `latest` points at the placeholder until the first trusted release moves it.
2. Attach the trusted publisher: `npm trust github <name> --repo code-yeongyu/senpi --file publish-npm.yml
   --allow-publish` (or the package's access page on npmjs.com: GitHub Actions, user `code-yeongyu`,
   repository `senpi`, workflow `publish-npm.yml`, no environment).

npm's trusted-publisher rules (docs.npmjs.com/trusted-publishers, read 2026-12-22): a new trusted publisher expires unless its
first publish succeeds within 2 days, and an expired one must be deleted and created again; `repository.url` in the published
`package.json` must match the GitHub repository exactly; the publish must run on a GitHub-hosted runner with npm 11.5.1 or later.

### Bundled Windows shell packages (senpi#9103)

`@code-yeongyu/senpi-shell-win32-x64` and `@code-yeongyu/senpi-shell-win32-arm64` take the same two steps, in this order:

1. Wait for a green `shell-prebuild.yml` run on `main`. Do not reserve the names or attach the trusted publishers earlier: the
   2 days would run out before there is anything to publish.
2. Reserve both names and attach both trusted publishers (steps 1 and 2 above). The placeholder holds no program.
   `npm-registry.mjs` does not list these names; `shell-release-guard.mjs` refuses a shell dispatch while either is unknown.
3. Within 2 days dispatch `publish-npm.yml` on `main` with only `shell_run_id` set to that run: first with `dry_run`, then live.

npm scans every new version before it is installable, usually for minutes, and answers 404 until then. A 404 after a publish is
not a failed publish. The `shell-wait` job waits for both arches. Then `shell-verify` checks their digests and provenance on GitHub-hosted Ubuntu.

- It ends PENDING (exit 75) when the deadline passes first. Never dispatch the version again: re-run that run's failed job, which
  only waits. After the run can no longer be re-run, use `shell-availability.mjs` by hand with the uploaded record.
- npm does not say through the registry whether a version is scanning, held for review or blocked. The package page and npm's mail
  to the maintainers do. Held: keep waiting. Blocked, for either arch: the version is abandoned, and the block can also suspend the
  package's trusted publisher, so check it before the next publish.
- An abandoned version, blocked or accepted for one arch only, is never promoted. Set `candidate.version` in
  `native/shell/pin.json` to the next patch version and start again from a new prebuild run.

### Second factor

Both steps ask for the npm account's second factor (a CLI web login and the package settings page both stop
at it), so they need the account owner present; the settings page form is the alternative to `npm trust`.

## Release entry graph validation

No native build is needed: every Bun build of the release entry graph keeps linkedom's optional
`canvas` external (`bun-release-externals.mjs`, senpi#6045), so a lifecycle-disabled install is enough. Run
`bun test scripts/release-graph-codemode.test.ts` followed by
`bun test scripts/release-graph-exclusions.test.ts`. The codemode suite rebuilds
all workspace entries and prepares compile assets before measuring real Bun output
contributions, so direct invocation also replaces stale `dist` from another branch.
The CI `Test (scripts)` job runs these commands in its
`Fresh release entry graphs (codemode and exclusions)` step, before either script
suite can invalidate generated output. These Bun `.ts` tests are not part of the
Node `.mjs` script-test glob. Run them only in a checkout whose generated outputs
you can rebuild; no source or package manifest is rewritten by this gate.

## changes.md tracker

`scripts/changes.md` is this directory's change tracker; the root `AGENTS.md` owns the policy.
`changes-md-policy.mjs` owns policy: canonical sections, path classification, coverage audit,
and the added-line restrictor: a PR only gets credit for tracker bullets its diff added.
`changes-fragments.mjs` parses per-PR fragments (`changes/unreleased/<pr>.md`) and plans the release-cut compile; `changes-fragments-gate.mjs` turns them into gate facts; `sync-changes-fragments.mjs` runs `compile` / `from-diff`; `check-pr-changelog-facts.mjs` collects the PR facts the gate judges. Only `release.mjs` compiles and deletes fragments before stamping; `main` keeps pending fragments between cuts.
`changes-md-git.mjs` owns git/filesystem collection (skips symlinked trackers, rejects option-like
`--base` revisions). `audit-changes-md.mjs` audits coverage; `check-pr-changelog.mjs` gates PRs
via `CHANGELOG_GATE_LABELS` / `CHANGELOG_GATE_BASE` env vars, never shell interpolation; entries
parse `## YYYY-MM-DD` and `## Title (YYYY-MM-DD)` dialects.

## prepare-senpi-bundled-workspaces.mjs

Vendors the never-published `pi-client`/`pi-protocol`/`senpi-machine-ops` build output under `vendor/` in the
`@code-yeongyu/senpi` tarball (emitted imports rewritten to relative paths), then
`stagePublishManifest` (`prepare-senpi-publish-manifest.mjs`) writes the real publish manifest:
the source dependency list minus the vendored packages, with every fork workspace reached through
its published `npm:@code-yeongyu/senpi-*` alias and no `bundleDependencies` (senpi#2360). The
tarball ships no `node_modules`; `senpi-publish-pack-checks.mjs` enforces that contract for the
senpi pack and checks each published alias package for its loader-visible files
(`pi-agent-core` tree-sitter assets, `pi-pty` `native/index.js` plus a warned-optional prebuild,
`senpi-codemode` sources) and rejects any published `*.map`. Staging dirties `packages/coding-agent/package.json`; restore with
`git checkout --` after it.

## Anti-patterns

- Don't hardcode `npm` as the child process manager. Use the detected PM from `package-manager.mjs`,
  and reach workspaces from root scripts only through `run-workspaces.mjs` (the root `AGENTS.md` lists the forbidden shapes).
- Never hand-edit `packages/coding-agent/install-lock/`; regenerate it with
  `generate-coding-agent-install-lock.mjs`.
- Never run `bun scripts/publish.mjs` without a prior build; it checks `dist/` exists, not
  freshness. Never commit `.env` files or print credentials in build logs.
- Lock generators refuse unreviewed install scripts; the allowlist is keyed by exact
  `name@version`, so bump the allowlist entry together with the dependency.
- Never reintroduce `bundleDependencies` in the senpi publish manifest: bun installs every
  declared dependency from the registry and keeps the bundled copy too (a duplicate tree), and
  bundled platform natives fail installs with EBADPLATFORM on every other platform.
