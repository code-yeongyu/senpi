<!-- changes-log: packages/coding-agent/src/cli/changes.md -->
## 2026-12-29 - The schedule runner works without a file watch (senpi#PR)

### What changed

- `packages/coding-agent/src/cli/schedule-watch.ts`: a `pending/` watch that the system refuses or ends is reported as one `watch_error` event, and the runner goes on with its poll.

### Why

- With the user's inotify watches used up, `senpi schedule run --watch` ended at start although its poll finds every job.

### Why an extension could not handle it

- The runner is its own process, started from the CLI.

### Expected merge conflict zones

- LOW: the watch in `runPasses`.

<!-- changes-log: packages/senpi-codemode/changes.md -->
## 2026-12-29 - An install waits for the lock without a file watch (senpi#PR)

### What changed

- `packages/senpi-codemode/src/environments/install-lock.ts`: the watch on the environment root is optional; the recheck every 500 ms ends the wait without it.

### Why

- With the user's inotify watches used up, a second session that installed into the same environment failed with `ENOSPC` instead of waiting.

### Why an extension could not handle it

- This is the extension that owns the lock.

### Expected merge conflict zones

- NONE: fork-only file.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- `senpi schedule run --watch` starts and keeps running when the system has no file watch left; new jobs start at the next poll ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))

<!-- changes-log: packages/senpi-codemode/CHANGELOG.md -->
### Fixed
- An install that waits for another session's install no longer fails when the system has no file watch left ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
