<!-- changes-log: packages/agent/src/changes.md -->
## 2026-12-25 - Windows shell resolution: empty WSL, later PATH matches, a refused start and a broken WSL failure (senpi#9497)

### What changed

- `packages/agent/src/harness/env/windows-bash.ts`: `isWslLauncherPath` also recognises the Microsoft Store WSL alias in `Microsoft\WindowsApps`, and `chooseBashMatch` picks the first `where` match that is not a WSL launcher, falling back to the first launcher. `wslLauncherFailed` tells a launcher failure (exit code outside 0-255, or WSL's `Wsl/Service/...` or `Error code: Wsl/` diagnostic, including UTF-16 output) from the command's own failure, and `wslLauncherFailureHint` names `SENPI_WINDOWS_SHELL=bundled`.
- `packages/agent/src/harness/env/shell-config.ts`: uses the chosen PATH match, treats a WSL launcher known to have no distribution as no shell so a corrupt bundled shell reports its recovery message, and gives a kept WSL launcher that hint when a usable bundled shell exists.
- `packages/agent/src/harness/env/nodejs.ts`: names the hint when the WSL launcher cannot start or the launcher itself fails; an ordinary failing command gets no hint.

### Why

- A real `bash.exe` later on PATH was ignored when the WSL launcher came first. A corrupt bundled shell never showed its recovery message when the only PATH bash was an empty WSL launcher. A registered WSL distribution can be broken without a probe telling us, so its failure now names the bundled shell.

### Why an extension could not handle it

- The harness resolves its shell below the extension API.

### Expected merge conflict zones

- LOW: `findBashOnPath` and the WSL branch of `getShellConfig` in `shell-config.ts`; the launcher helpers in `windows-bash.ts`; the spawn-error and completion paths in `nodejs.ts`.

<!-- changes-log: packages/agent/CHANGELOG.md -->
### Fixed

- On Windows, a real `bash.exe` later on PATH is used instead of the WSL launcher listed first, and the Store WSL alias counts as the launcher. A known-empty WSL launcher with a broken bundled shell now shows the bundled shell recovery error. When a registered WSL launcher itself fails beside a usable bundled shell, the error names `SENPI_WINDOWS_SHELL=bundled` ([#9497](https://github.com/code-yeongyu/senpi/issues/9497))

<!-- changes-log: packages/coding-agent/src/utils/changes.md -->
## 2026-12-25 - Windows shell resolution: first non-launcher match, a re-probed start and a WSL failure hint (senpi#9497)

### What changed

- `packages/coding-agent/src/utils/shell.ts` and `packages/coding-agent/src/utils/windows-bash-shell.ts`: PATH lookup uses the shared `chooseBashMatch` (the first `where` match that is not the WSL launcher, including the Store alias), a known-empty WSL launcher counts as no shell for every caller except config commands, and a kept WSL launcher beside a usable bundled shell carries the `failureHint` in `ShellConfig`.
- `packages/coding-agent/src/utils/bundled-shell.ts`: the start probe keeps only a good answer; a refused start is probed again on the next command.

### Why

- The first WSL launcher on PATH hid a real bash later on PATH and, beside a corrupt bundle, hid the recovery message. Security software can allow a refused shell while senpi runs.

### Why an extension could not handle it

- Shell resolution and the bundled start probe are core utilities that the built-in tools and terminal sessions import.

### Expected merge conflict zones

- LOW: the PATH step of `resolveWindowsBashShell`, `findExecutableOnPath` in `shell.ts`, and `createStartProbe` in `bundled-shell.ts`.

<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/terminal/changes.md -->
## 2026-12-25 - A failed WSL launcher names the bundled shell in the terminal (senpi#9497)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/runtime-session.ts`, `tools/spawn.ts` and `tools/bash.ts`: a terminal session keeps the resolver's `failureHint` for a kept WSL launcher. The bash tool names it on a nonzero exit only when `wslLauncherFailed` says the launcher itself failed, `spawnCommandSession` names it when the session cannot be created, and `exitResult.error` of a session whose shell did not start carries it in its message.

### Why

- A registered WSL distribution can be broken and kept first without a probe; a failing command inside a working WSL must not get the hint, while a launcher failure names `SENPI_WINDOWS_SHELL=bundled`.

### Why an extension could not handle it

- The terminal tools resolve the shell and own the session exit text.

### Expected merge conflict zones

- LOW: session create options in `spawn.ts`, the nonzero-exit text in `tools/bash.ts` and the `exitResult` getter in `runtime-session.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed

- On Windows, senpi uses the first `bash.exe` on PATH that is not the WSL launcher (System32, Sysnative or the Store alias), so a real bash later on PATH now wins. A known-empty WSL launcher with a broken bundled shell shows the recovery error, a shell start Windows refused is checked again on the next command, and a registered WSL launcher that itself fails beside a usable bundled shell names `SENPI_WINDOWS_SHELL=bundled` ([#9497](https://github.com/code-yeongyu/senpi/issues/9497))

<!-- changes-log: scripts/changes.md -->
## 2026-12-25 - shell-resolve models an empty WSL launcher, several `where` matches, an allowed start and a broken WSL failure (senpi#9497)

### What changed

- `scripts/check-tla-mutations.mjs`: `shell-resolve` plants faults for the new invariants (`emptyLauncherNeverRuns`, `laterBashBeatsLauncher`, `aliasIsNotRealBash`, `allowedShellIsUsed`, `brokenWslFailureNamesBundled`) and restates the start-probe fault as a good answer probed once.
- `specs/tla/shell-resolve.tla.ts`: models several `where` matches including the Store alias, a known-empty WSL launcher, a later command after the user allows a refused bundled shell, and a registered but broken WSL launcher whose failure names the bundled shell.

### Why

- The model now covers the Windows shell fixes.

### Why an extension could not handle it

- This is repository tooling.

### Expected merge conflict zones

- LOW: the `shell-resolve` fault rows and the model state.
