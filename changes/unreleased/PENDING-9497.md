<!-- changes-log: packages/agent/src/changes.md -->
## 2026-12-23 - A WSL launcher without a distribution no longer hides the bundled shell (senpi#9497)

### What changed

- `packages/agent/src/harness/env/windows-bash.ts`: `mayHaveWslDistribution` reads once per process whether the registry names a default WSL distribution.
- `packages/agent/src/harness/env/shell-config.ts`: when the `bash.exe` on PATH is the WSL launcher and a bundled shell is usable, the launcher is kept only if WSL may have a distribution.

### Why

- Windows can have the launcher without any distribution. Every command then failed although the bundled shell was installed.

### Why an extension could not handle it

- The harness resolves its shell below the extension API.

### Expected merge conflict zones

- LOW: the PATH step of `getShellConfig` in `shell-config.ts`.

<!-- changes-log: packages/agent/CHANGELOG.md -->
### Fixed

- On Windows without Git Bash, commands run in the bundled shell instead of failing when `C:\Windows\System32\bash.exe` is present but WSL has no Linux distribution. A WSL with a distribution is still used ([#9497](https://github.com/code-yeongyu/senpi/issues/9497))

<!-- changes-log: packages/coding-agent/src/utils/changes.md -->
## 2026-12-23 - A WSL launcher without a distribution no longer hides the bundled shell (senpi#9497)

### What changed

- `packages/coding-agent/src/utils/windows-bash-shell.ts`: the same rule for the bash tool, terminal sessions and `!` commands. Config commands keep the launcher, as before.

### Why

- Every command failed on Windows without Git Bash when the launcher was present and WSL had no distribution.

### Why an extension could not handle it

- Shell resolution is a core utility that the built-in tools import.

### Expected merge conflict zones

- LOW: the PATH step of `resolveWindowsBashShell`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed

- On Windows without Git Bash, commands run in the bundled shell instead of failing when `C:\Windows\System32\bash.exe` is present but WSL has no Linux distribution. A WSL with a distribution is still used ([#9497](https://github.com/code-yeongyu/senpi/issues/9497))

<!-- changes-log: .github/changes.md -->
## 2026-12-23 - One more bundled shell case on Windows (senpi#9497)

### What changed

- `.github/workflows/ci.yml`: the bundled shell end-to-end step expects seven executed tests.

### Why

- The new case runs with the WSL launcher on PATH and no distribution, which the Windows runners have.

### Why an extension could not handle it

- This is repository CI.

### Expected merge conflict zones

- LOW: the `--expect` count of the bundled shell step.

<!-- changes-log: scripts/changes.md -->
## 2026-12-23 - Two faults for the WSL launcher rule (senpi#9497)

### What changed

- `scripts/check-tla-mutations.mjs`: `shell-resolve` gets the old order and a rule that takes a working WSL away. `scripts/realm-census.json` classifies the kept registry answer.

### Why

- The model had no state for a launcher that cannot run a command.

### Why an extension could not handle it

- This is repository tooling.

### Expected merge conflict zones

- LOW: the `shell-resolve` faults.
