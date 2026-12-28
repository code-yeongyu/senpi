<!-- changes-log: packages/coding-agent/src/core/changes.md -->
## 2026-12-28 - Keep session holder records published when directory watches fail (senpi#PR)

### What changed

- `packages/coding-agent/src/core/session-holder-republish.ts`: warn once per process when a watch is refused, check held records every 30 seconds until watches recover or holds end, and replace Linux watches when the watched directory moves or disappears.

### Why

- Exhausting inotify resources prevented sessions from opening. A watch left on a removed directory missed later removals of its replacement.

### Why an extension could not handle it

- Core registers the watches while opening the session and owns the holder records and their write fences.

### Expected merge conflict zones

- LOW: watch registration, repair scheduling and release in `packages/coding-agent/src/core/session-holder-republish.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- Sessions open even when file watches are exhausted, and Linux restores holder records after repeated directory removals ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
