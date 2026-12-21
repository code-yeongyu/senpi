# bun install & package management

## Session rules first — each one cost a past session hours

- **Unattended installs block on prompts.** A repo's `prepare` script can ask a question (desktop's `vp config` git-hook prompt sat at 0% CPU for 14 min); run installs with `CI=1`, stdin closed, visible output in a background bash session — never `bun install | tail` (2026-10-15/19/20). If a process shows 0 CPU and no network while the package set stopped changing, it is prompting or wedged: inspect the child, do not start tests.
- **`--ignore-scripts` leaves `node_modules/bun` as a placeholder.** When a repo pins `bun` as a devDependency, the npm `bun` package's bin is a stub until its postinstall runs; with `node_modules/.bin` first on PATH every `bun …` script then fails ("Bun's postinstall script was not run", ENOEXEC). Run `(cd node_modules/bun && node install.js)` after an `--ignore-scripts` install, or keep the system `bun` ahead on PATH (2026-10-06, 10-26, 10-31). Never `bun add bun` anywhere: it installs that placeholder over the real runtime; upgrade with `bun upgrade`.
- **Global installs stay task-local.** A global npm/bun install can replace `~/.bun/bin/bun` with a broken shim and a stray `bun` in `~/.bun/install/global/node_modules/.bin` shadows the real one on PATH. Use `BUN_INSTALL=$RUN_TMP/bun-global` for globals a task needs (2026-10-10, 10-22).
- **`bun add` with no package.json in cwd edits the nearest ancestor** — it once rewrote `~/package.json` + `~/bun.lock` (2026-10-27). Check `pwd` first.
- **Never swap a box-wide Bun pin for one job**: run the repo's pinned Bun from a task-local path. Two jobs swapping the shared pin corrupted each other's evidence (2026-10-16/18).
- **`--frozen-lockfile` refuses only missing packages**; it does not prove `node_modules` matches, and a post-rebase `bun install` can rewrite `bun.lock` with incidental range churn — diff the lockfile before committing (2026-09-21, 10-05, 10-26). `~/.bun/install/cache` is shared by every project: never delete it for disk space; `bun pm cache prune --max-age 7` is the tool.
- **Symlinked `node_modules` from another checkout is stale and mutable**: package scripts rewrite files in place, so every concurrent run gets its own install (2026-09-30). Concurrent installs in worktrees that share one `.git` contend on its lock — stagger them (2026-10-19).

## Offline, cached and CI installs

```bash
bun install --prefer-offline          # use cached manifests regardless of age; fetch only what is missing — fast fresh worktrees
bun install --offline                 # no network at all; a missing package is a named error
bun pm fetch                          # download every dependency into the cache; no node_modules, no scripts, lockfile untouched
bun pm cache pack .ci/bun-cache.pack  # after an install: one file with the cache entries the lockfile needs
bun pm cache unpack .ci/bun-cache.pack && bun install --frozen-lockfile   # on another runner
bun pm cache prune --max-age 7        # drop old cache entries (--dry-run lists)
BUN_CONFIG_HTTP_RETRY_BACKOFF=250 bun install   # registry retries 250 ms → 4 s (default 50 ms → 800 ms, ±20% jitter, Retry-After honoured)
```

Docker: keep downloads in a layer that only changes with the lockfile, build with devDeps, ship without:

```dockerfile
COPY package.json bun.lock ./
RUN bun pm fetch
COPY . .
RUN bun install --offline --frozen-lockfile
RUN bun run build && bun prune --production
```

`bunfig.toml`: `[install] offline = true` / `prefer = "offline"`. Linux installs skip the native build for the other libc (`--libc musl` for an Alpine image built elsewhere, `--libc '*'` for both).

## Diagnose and fix the tree

```bash
bun why lodash                       # which dependents pull a package in (deduped tree); bun pm ls lodash lists installed copies
bun pm diff react                    # lockfile version → latest; un-minifies before diffing;
bun pm diff react@18.2.0 19.0.0      # summary flags new install scripts + new child_process/fs/net/vm imports
bun outdated                         # what bun update would change; bun update --depth 0 touches only package.json deps
bun audit fix                        # upgrade vulnerable packages to safe versions; --latest allows majors; --dry-run
bun pm scan                          # security-scanner pass over the whole lockfile
bun dedupe                           # collapse duplicate versions in bun.lock; --check fails CI on dupes
bun prune --production               # delete node_modules entries not in bun.lock; --check only reports (exit 1 if anything)
bun pm licenses --prod --json        # dependency license inventory
bun patch pkg && bun patch --commit pkg   # edit a dependency in place; never hand-edit the .patch (2026-09-11)
```

`bun install` warns about deprecated packages and prefers non-deprecated versions when resolving a range.

`bun update` also updates transitive dependencies, `bun update zod` updates zod everywhere it appears, and `bun update '@types/*' --latest` takes patterns; `bun update <name>` exits 1 when nothing depends on it. `bun add --dev x` moves an existing dependency between groups.

## Monorepo: --filter and --catalog

```bash
bun add zod --filter api          # add to one workspace from the repo root
bun run --filter 'web...' build   # web + its dependencies; '...web' = its dependents
bun add react --catalog           # add to root catalog, write "catalog:" in the workspace
```

Plain `bun add x` in a workspace whose default catalog lists `x` writes `catalog:` automatically. `--filter '{packages}'` selects every workspace under a directory; `bun publish --recursive --filter "@acme/*"` publishes a monorepo in dependency order, skipping private and already-published versions.

- `"workspaces": { "packages": [...], "selfContained": ["apps/desktop"] }` gives a workspace its own full `node_modules` (Electron and other layout-sensitive tools).
- `"packageExtensions": { "legacy-plugin@2": { "dependencies": { "lodash": "^4" } } }` adds a dependency a package forgot to declare — the isolated linker needs it.
- `"dep": "link:./vendor/dep"` symlinks a directory without `bun link`; `file:` folder deps are installed as hardlinks in 1.4.4 (per-file symlinks in 1.4.3), which changes what "no links in node_modules" checks see (senpi#4223).
- With the isolated linker, a root-level non-workspace directory (`scripts/`) cannot import `@scope/pkg`; make it a workspace package (2026-10-02).

## Nested overrides

```json
{
  "overrides": {
    "express": { "qs": "6.13.0" },
    "lodash@<4.17.21": "4.17.21"
  }
}
```

npm nested form, yarn `a/b`, pnpm `a>b` all work; overrides can be version-scoped. Lockfiles using these become `lockfileVersion: 3` (older Bun can't read them). Overrides are NOT applied to an `npm:` alias spec (2026-10-02). Peer dependencies resolve like pnpm since 1.4.4: a peer nobody provides gets a version inside its range instead of whatever another package installed.

## Supply-chain hardening

- **`trustedDependencies` auto-trust is npm-registry-only**: a `git:`/`github:`/`file:` package named `esbuild` gets NO trust from the default list — list it yourself. Names match exactly (not by hash).
- **`nativeDependencies`**: for packages shipping prebuilt binaries as per-platform optionalDependencies, Bun links the right binary directly instead of running postinstall. **`ignoreScripts`** skips a package's lifecycle scripts even if trusted.

```json
{ "nativeDependencies": ["esbuild"], "ignoreScripts": ["sharp"] }
```

## Flags, env and bunx

- `bun install` translates npm/Yarn/pnpm flags (`--immutable`, `--save-dev`, `--node-linker=isolated` …) and **rejects unknown flags** — `--frozen-lockfil` used to run a plain install silently in CI.
- `bun install --env-file ci.env`, `bunx --env-file ci.env prisma migrate deploy`, `bunx --cwd packages/api <tool>`, `bunx -p pkg cmd` (pkg's bins first on PATH), `bunx --trust` (run the tool's lifecycle scripts).
- `[install] minimumReleaseAge = "3d"` with `minimumReleaseAgeExcludes = ["typescript@5.9.3"]` delays fresh releases except a named one.
- `NPM_CONFIG_USERCONFIG` from `actions/setup-node` is read, so private registries work in CI without copying `.npmrc`.

## Defaults that surprise

- `[install] linker = "isolated"` extracts each package once into Bun's global cache and symlinks it into `node_modules/.bun/` (warm-cache CI installs of 1,400 packages ran 7x faster); it is opt-in for existing projects.
- New monorepos default to `linker: "isolated"` (`configVersion: 1` in bun.lock). Existing lockfiles keep hoisted. Pin `linker = "hoisted"` to opt out.
- `bun.lock` is `lockfileVersion: 2`: out-of-registry tarballs need integrity hashes; git entries validated against path traversal. Run `bun install` to migrate. 1.4.4 adds `hasInstallScript` and `libc` keys that older Bun drops on its next save.
- A project's `bunfig.toml` overrides `.npmrc` for the same key.
- Removing a dependency from `package.json` removes it from `node_modules`; `--frozen-lockfile` fails when a direct dependency is locked outside its range and names the dependency that changed.
- `bun publish` refuses a prerelease version without `--tag`, and `--provenance` is an error instead of being ignored. Git dependencies need Git 2.24 or later.
- `[1.5]` A tarball-URL dependency gets the `.npmrc` credentials configured for its host; `BUN_INSTALL` must be an absolute path for global installs; the list of loaded `.env` files prints only with `--verbose`.
- Yarn Berry (`yarn.lock` v2+) lockfiles migrate on `bun install`, all-or-nothing: when a pin cannot be kept, Bun says why and resolves from `package.json`.
