<!-- changes-log: .github/changes.md -->
## 2026-12-22 - The kill_bash report tests run on Windows (senpi#9454)

### What changed

- `.github/workflows/ci.yml`: the "Terminal extension + shell resolution tests" step of `Windows combined` and `macOS combined` also runs `test/suite/regressions/9454-kill-bash-programs-may-remain.test.ts`.

### Why

- The tests simulate a Windows host and ran only on Linux. On a real Windows runner all nine failed, and no job showed it. Both jobs keep the same command, which a test requires.

### Why an extension could not handle it

- Repository CI.

### Expected merge conflict zones

- LOW: the file list of that step.

<!-- changes-log: scripts/changes.md -->
## 2026-12-22 - The Windows suite list names the kill_bash report tests (senpi#9454)

### What changed

- `scripts/ci-macos-combined.test.mjs`: the expected command of the `terminal_extension` step contains the added file.

### Why

- The list pins what each Windows step runs.

### Why an extension could not handle it

- Repository validation scripts.

### Expected merge conflict zones

- LOW: the `terminal-cross-os` entry.
