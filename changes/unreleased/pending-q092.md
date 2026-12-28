<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/terminal/changes.md -->
## 2026-12-28 - Pace monitor wakes on a steady clock (#PR)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/monitor-notify.ts` measures wake budgets, rate limits and streaks with `performance.now()` instead of the wall clock.

### Why

- A wall clock that steps back one hour took an hour of refill away from every command monitor's wake budget. The monitors kept matching lines but did not wake the session, and setting the clock right again did not help.

### Why an extension could not handle it

- This is the terminal builtin's own delivery queue.

### Expected merge conflict zones

- LOW: `systemScheduler` in `packages/coding-agent/src/core/extensions/builtin/terminal/monitor-notify.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- Command monitors keep waking the session after the system clock steps back ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
