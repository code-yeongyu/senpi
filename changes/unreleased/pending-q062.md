<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/terminal/changes.md -->
## 2026-12-28 - Save the file watch baseline at registration (senpi#PR)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/monitor.ts` captures the registry checkpoint in the file spec. `packages/coding-agent/src/core/extensions/builtin/terminal/tools/monitor-manifest-binding.ts` no longer schedules a separate baseline write.
- `packages/coding-agent/src/core/extensions/builtin/terminal/terminal-manifest-model.ts` and `packages/coding-agent/src/core/extensions/builtin/terminal/terminal-manifest.ts` carry that baseline into the awaited registration write. Later checkpoints still debounce for 30 seconds and flush on shutdown.
- `packages/coding-agent/src/core/extensions/builtin/terminal/durable-file.ts` reports an existing file when an older create watch has no checkpoint.

### Why

- A restart before the debounce timer fired lost the watch even though the tool had already reported success.

### Why an extension could not handle it

- The terminal builtin owns the live file identity, the manifest write and the restore comparison.

### Expected merge conflict zones

- LOW: file spec capture, manifest entry construction and detached file comparison.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- Persistent file monitors now survive a restart immediately after registration. Older create watches missing their baseline report files found on restart ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
