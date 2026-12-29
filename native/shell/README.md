# Bundled shell

`pin.json` names the shell senpi ships. `published` is what users get: a version, the upstream commit it was built from, and the sha256 and size of every executable for each target. `candidate` is what `shell-prebuild.yml` builds next. Its `targets` lists the systems that version is for; without the list it is for Windows x64 and arm64. Until the first promotion `published` is `null`: senpi then declares no shell dependency, the archives carry no shell, and every script below says so and exits 0.

## Build

The live build path is `shell-prebuild.yml`: cargo with MSVC, natively on `windows-latest` (x64) and `windows-11-arm` (arm64), from the pinned upstream commit with its own Rust toolchain and lockfile plus the three overlay programs in `overlay/`. Both targets link the MSVC runtime statically.

After inspection, smoke tests, notice verification and a Microsoft Defender scan, each `senpi-shell-win32-<arch>` artifact contains `bash.exe`, `sh.exe`, `tools/timeout.exe`, `manifest.json`, `LICENSE` and `THIRD-PARTY-NOTICES.txt`. Four conformance legs then test those artifacts. The workflow also runs when the overlay, the workflow or the suite changes, not only when the commit moves.

The conformance gate records `nohup` and `setsid` as intentionally unavailable on Windows (both return exit 127); they are not shipped by the pinned engine. The upstream follow-up is tracked at [can1357/oh-my-pi#23715](https://github.com/can1357/oh-my-pi/issues/23715).

For macOS and Linux the same workflow builds one program, `bash`, because these systems have their own `sh` and `timeout`:

- **Linux** links with Zig against glibc 2.17, so the shell runs on Debian 10 and newer. Alpine has no glibc: npm does not install the package there, and senpi uses the system shell.
- **macOS** needs version 11 or newer. The program carries an ad-hoc signature, as the `pi` program of the release archives does. It is not notarized. macOS asks for that only when a browser downloaded the file.
- Both run the common part of the conformance suite beside a system bash. macOS has bash 3.2, so its oracle comes from Homebrew.

## Where the shell ships

| Channel | How | Check |
| --- | --- | --- |
| npm, bun, pnpm | `@code-yeongyu/senpi-shell-win32-x64` and `-arm64` are optional dependencies of `@code-yeongyu/senpi` at exactly `published.version`; their `os` and `cpu` keep them off every other machine | `shell-pin.mjs --check`, `generate-senpi-shell-platform-lock.mjs --check`, `shell-install-matrix.mjs` on Windows |
| `pi-<system>-<arch>` archives | `build-binaries.sh` runs `stage-bundled-shell.mjs --from-registry` into `native/shell/<target>/`, for a target that has a published shell | `stage-bundled-shell.mjs --verify` on the extracted archive |

The contract is `specs/tla/shell-install.tla.ts`. The two packages have their own version and are not part of the lockstep release.

## Bump the shell

A bump is two pull requests with a publication between them.

1. **Candidate PR.** Set `candidate` in `pin.json`: the new upstream commit (40 hex digits, never a tag), its tag for the reader, and a version greater than `published.version`. If the overlay changed, set `overlay.sha256` too. The pull request runs the Linux checks.
2. **Build.** The merge to `main` starts `shell-prebuild.yml`. Wait for every build, both scans and every conformance leg to be green.
3. **Publish.** Dispatch `publish-npm.yml` on `main` with only `shell_run_id` set to that run, first with `dry_run: true`, then live. Its `shell-verify` job prints one line per target with the version and the digest and size of each executable. `scripts/AGENTS.md` ("Bundled Windows shell packages") covers reserving the names, npm's scan and a pending or blocked version.
4. **Promotion PR.** Copy `commit`, `tag` and `version` from `candidate` into `published`, add `artifacts` from the printed lines (`{"win32-x64": {"files": ...}, ...}`), and set `candidate` to `null`. Set the shell `optionalDependencies` in `packages/coding-agent/package.json` to the new version. Then:

   ```bash
   node scripts/shell-pin.mjs --write-constant
   PI_ALLOW_LOCKFILE_CHANGE=1 npm install --package-lock-only --ignore-scripts
   node scripts/generate-senpi-shell-platform-lock.mjs
   bun run refresh-lock
   node scripts/shell-pin.mjs --check
   node scripts/generate-senpi-shell-platform-lock.mjs --check
   ```

   `pin-verify` (`shell-pin-verify.yml`) gates this pull request: it downloads both packages and refuses any commit or byte other than the recorded one. No pull request may change `published`, senpi's dependencies or a lockfile without it, and a promotion never merges while it is red or missing.
5. **After the merge.** `shell-e2e.yml` installs and upgrades the packages with npm, bun and pnpm on both architectures. The next senpi release ships the new shell.

All targets of a version form one shell release. If only some publish, or npm blocks one, that version is abandoned: set `candidate.version` to the next patch version and start again from a new build.

**Rollback.** Open a new pull request that points `published`, the generated constant, both dependency versions and the lockfiles back at the previous verified release, then cut a normal senpi release. Packages are never unpublished or overwritten.

## Names and provenance

The Windows package names were reserved with the placeholder version `0.0.0-reserve.0`, which holds only a `package.json`. Every version that carries executables is published by `publish-npm.yml` under its own OIDC identity, with provenance, and `pin-verify` refuses a version without it.

## The model

`specs/tla/shell-pin-chain.tla.ts` describes this procedure up to the promotion:

| Repository | Model |
| --- | --- |
| `candidate` in `pin.json` | `pinned` |
| uploaded `senpi-shell-win32-<arch>` artifacts | `published`; `publishedMatchesPin` says both come from the pinned commit |
| conformance jobs | `conform` |
| promotion PR | `mergePin(commit)`; `pin-verify` is the guard that refuses any commit other than the tested one (`promotionRecordsTestedCommit`) |
| senpi release | `release`; `releaseIsWhole` says it ships both architectures from that commit |
