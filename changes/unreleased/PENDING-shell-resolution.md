<!-- changes-log: packages/agent/src/changes.md -->
## 2026-12-25 - Windows shell resolution: empty WSL, later PATH matches and a refused start (senpi#9497)

### What changed

- `packages/agent/src/harness/env/windows-bash.ts`: `isWslLauncherPath` also recognises the Microsoft Store WSL alias in `Microsoft\WindowsApps`, and `chooseBashMatch` picks the first `where` match that is not a WSL launcher, falling back to the first launcher.
- `packages/agent/src/harness/env/shell-config.ts`: uses the chosen PATH match, and treats a WSL launcher known to have no distribution as no shell so a corrupt bundled shell reports its recovery message.

### Why

- A real `bash.exe` later on PATH was ignored when the WSL launcher came first. A corrupt bundled shell never showed its recovery message when the only PATH bash was an empty WSL launcher.

### Why an extension could not handle it

- The harness resolves its shell below the extension API.

### Expected merge conflict zones

- LOW: `findBashOnPath` and the WSL branch of `getShellConfig` in `shell-config.ts`; the launcher helpers in `windows-bash.ts`.

<!-- changes-log: packages/agent/CHANGELOG.md -->
### Fixed

- On Windows, a real `bash.exe` later on PATH is used instead of the WSL launcher listed first, and the Store WSL alias counts as the launcher. A known-empty WSL launcher with a broken bundled shell now shows the bundled shell recovery error ([#9497](https://github.com/code-yeongyu/senpi/issues/9497))

<!-- changes-log: packages/coding-agent/src/utils/changes.md -->
## 2026-12-25 - Windows shell resolution: first non-launcher match and a re-probed start (senpi#9497)

### What changed

- `packages/coding-agent/src/utils/shell.ts` and `packages/coding-agent/src/utils/windows-bash-shell.ts`: PATH lookup uses the shared `chooseBashMatch` (the first `where` match that is not the WSL launcher, including the Store alias), and a known-empty WSL launcher counts as no shell for every caller except config commands.
- `packages/coding-agent/src/utils/bundled-shell.ts`: the start probe keeps only a good answer; a refused start is probed again on the next command.

### Why

- The first WSL launcher on PATH hid a real bash later on PATH and, beside a corrupt bundle, hid the recovery message. Security software can allow a refused shell while senpi runs.

### Why an extension could not handle it

- Shell resolution and the bundled start probe are core utilities that the built-in tools and terminal sessions import.

### Expected merge conflict zones

- LOW: the PATH step of `resolveWindowsBashShell`, `findExecutableOnPath` in `shell.ts`, and `createStartProbe` in `bundled-shell.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed

- On Windows, senpi uses the first `bash.exe` on PATH that is not the WSL launcher (System32, Sysnative or the Store alias), so a real bash later on PATH now wins. A known-empty WSL launcher with a broken bundled shell shows the recovery error, and a shell start Windows refused is checked again on the next command ([#9497](https://github.com/code-yeongyu/senpi/issues/9497))

<!-- changes-log: scripts/changes.md -->
## 2026-12-25 - shell-resolve models an empty WSL launcher, several `where` matches and an allowed start (senpi#9497)

### What changed

- `scripts/check-tla-mutations.mjs`: `shell-resolve` plants faults for the new invariants (`emptyLauncherNeverRuns`, `laterBashBeatsLauncher`, `aliasIsNotRealBash`, `allowedShellIsUsed`) and restates the start-probe fault as a good answer probed once.
- `specs/tla/shell-resolve.tla.ts`: models several `where` matches including the Store alias, a known-empty WSL launcher, and a later command after the user allows a refused bundled shell.

### Why

- The model now covers the Windows shell fixes.

### Why an extension could not handle it

- This is repository tooling.

### Expected merge conflict zones

- LOW: the `shell-resolve` fault rows and the model state.
