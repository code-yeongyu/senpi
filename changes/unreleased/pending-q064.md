<!-- changes-log: .github/changes.md -->
## 2026-12-29 - The Linux native addons run in CI on both architectures (senpi#PR)

### What changed

- `.github/workflows/native-prebuilds.yml`: a new job, `linux-native`, on `ubuntu-latest` and `ubuntu-24.04-arm`. It runs the Rust tests of `senpi-pty` and `senpi-grep`, loads the Linux prebuilds that this workflow reused or built, checks that a terminal session reports the `native` backend, and runs the PTY and terminal suites with them.
- `scripts/release-runner-event-guard.test.mjs`, `scripts/ci-platform-scope.test.mjs`: pin that job to GitHub-hosted Ubuntu and out of every release.

### Why

- Both Linux targets are cross-built, so their tests and their load probe were skipped, and the Linux jobs of `ci.yml` have no addon and test the pipe fallback. A native PTY that hung on Linux passed every check, and a Linux arm64 build that does not load would have shipped.

### Why an extension could not handle it

- This is repository CI.

### Expected merge conflict zones

- LOW: the end of the `build` job in `native-prebuilds.yml`.
