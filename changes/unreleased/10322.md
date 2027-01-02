<!-- changes-log: packages/coding-agent/src/core/changes.md -->
## 2027-01-02 - The footer's cost counts everything a session was billed (senpi#10293)

### What changed

- `packages/coding-agent/src/core/usage-totals.ts`: `entryUsage()` says what one entry was billed. The footer's running totals, `/session` and its cost list all use it.
- `packages/coding-agent/src/core/session-manager.ts`: the running totals count tool results, usage rows, compactions, branch summaries and cache prewarms, not only answers. The cache hit rate stays the last answer's.
- `packages/coding-agent/src/core/agent-session.ts`: `getSessionStats()` uses `entryUsage()`.
- `packages/coding-agent/src/core/session-entry-skeleton.ts`: a loaded entry keeps its billed usage.

### Why

- `packages/coding-agent/src/core/usage-totals.ts`: three places had their own idea of what counts.
- `packages/coding-agent/src/core/session-manager.ts`: the footer's cost left out what `docs/usage.md` says it includes.
- `packages/coding-agent/src/core/agent-session.ts`: `/session` and the footer have to name the same cost.
- `packages/coding-agent/src/core/session-entry-skeleton.ts`: without it the cost went down when a session was opened again.

### Why an extension could not handle it

- `packages/coding-agent/src/core/usage-totals.ts`, `packages/coding-agent/src/core/session-manager.ts`, `packages/coding-agent/src/core/agent-session.ts`, `packages/coding-agent/src/core/session-entry-skeleton.ts`: the session's own totals and the built-in cache warming.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/usage-totals.ts`, `entryUsage()` beside `addUsageToTotals()`.
- LOW: `packages/coding-agent/src/core/session-manager.ts`, `_accumulateUsage()`.
- LOW: `packages/coding-agent/src/core/agent-session.ts`, the loop in `getSessionStats()`.
- LOW: `packages/coding-agent/src/core/session-entry-skeleton.ts`, `nestedStructure()` and the list of structural custom data.

<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/cache-keepalive/changes.md -->
## 2027-01-02 - The footer's cost counts everything a session was billed (senpi#10293)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/cache-keepalive/index.ts`: each ping leaves a usage row of kind `cache_warm`.
- `packages/coding-agent/src/core/extensions/builtin/cache-keepalive/session-prewarm.ts`: a warm request is priced by `calculateCost()`, one-hour cache writes and price tiers included.

### Why

- `packages/coding-agent/src/core/extensions/builtin/cache-keepalive/index.ts`: a ping costs money and was recorded without its price.
- `packages/coding-agent/src/core/extensions/builtin/cache-keepalive/session-prewarm.ts`: the own sum priced a one-hour write like a short one.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/cache-keepalive/index.ts`, `packages/coding-agent/src/core/extensions/builtin/cache-keepalive/session-prewarm.ts`: the session's own totals and the built-in cache warming.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/extensions/builtin/cache-keepalive/index.ts`, `ping()`.
- LOW: `packages/coding-agent/src/core/extensions/builtin/cache-keepalive/session-prewarm.ts`, `warmUsage()`.

<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/compaction/changes.md -->
## 2027-01-02 - The footer's cost counts everything a session was billed (senpi#10293)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/summary-usage.ts`: `recordCallUsage()` writes a row of any kind; the summary row uses it.

### Why

- `packages/coding-agent/src/core/extensions/builtin/compaction/summary-usage.ts`: a ping needs the same guards as a summary.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/compaction/summary-usage.ts`: the session's own totals and the built-in cache warming.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/extensions/builtin/compaction/summary-usage.ts`, the two functions.

<!-- changes-log: packages/coding-agent/src/modes/interactive/changes.md -->
## 2027-01-02 - The footer's cost counts everything a session was billed (senpi#10293)

### What changed

- `packages/coding-agent/src/modes/interactive/interactive-mode.ts`: a usage row draws the screen again.

### Why

- `packages/coding-agent/src/modes/interactive/interactive-mode.ts`: the footer of an idle session would show the new cost only with the next key.

### Why an extension could not handle it

- `packages/coding-agent/src/modes/interactive/interactive-mode.ts`: the session's own totals and the built-in cache warming.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/modes/interactive/interactive-mode.ts`, the `entry_appended` case.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed

- The cost at the bottom of the screen counts everything the session was billed: besides the answers also tools, summaries and the requests that keep the cache warm. It is now the same as in `/session`, and stays the same when the session is opened again ([#10293](https://github.com/code-yeongyu/senpi/issues/10293))
