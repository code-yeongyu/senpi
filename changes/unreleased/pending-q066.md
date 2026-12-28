<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/goal/changes.md -->
## 2026-12-28 - Keep the provider backoff across the fast retries of a turn (senpi#PR)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/goal/monitor-continuation.ts` clears the provider retry count, and the wake count of a limit wait, only when the ended run holds an answer of the provider, not when it failed and is retried.

### Why

- Every fast retry inside a turn emits `agent_end` with `willRetry`. That cleared the count, so each continuation was taken for the first one and started at once: an outage of about five minutes spent the continuation cap and stopped the goal (senpi#3264).

### Why an extension could not handle it

- The count is private state of the goal builtin.

### Expected merge conflict zones

- LOW: the state reset at the top of `afterAgentEnd`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- A goal waits longer between continuations while the provider is down, instead of spending them all within about five minutes and stopping ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
