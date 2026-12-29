<!-- changes-log: packages/senpi-codemode/changes.md -->
## 2026-12-29 - What an eval cell starts is the first to go when memory runs out on Linux (senpi#PR)

### What changed

- `packages/senpi-codemode/src/kernels/shared/oom-score.ts` (new): writes `oom_score_adj` 1000 for a process, as `packages/pty/src/oom-score.ts` does for terminal commands.
- `packages/senpi-codemode/src/kernels/py/process.ts`, `packages/senpi-codemode/src/kernels/shared/subprocess-process.ts`: every kernel that runs in a process of its own gets that score at its spawn, and what its cells start inherits it.
- `packages/senpi-codemode/src/kernels/js/worker-children.ts`, `packages/senpi-codemode/src/kernels/js/worker-runtime.js`: a worker cell runs inside the session, so the host marks each child the worker reports. A child that the cell detached is now reported too, for this only.

### Why

- These processes inherited the score of the session. When many of them passed a memory limit together, the kernel ended the biggest process of equal score: the session.

### Why an extension could not handle it

- The kernels are started by this package.

### Expected merge conflict zones

- LOW: `track` in `worker-children.ts`, `#trackChild` in `worker-runtime.js`.

<!-- changes-log: packages/senpi-codemode/CHANGELOG.md -->
### Fixed
- On Linux, when memory runs out, the kernel ends what an eval cell started instead of the session ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
