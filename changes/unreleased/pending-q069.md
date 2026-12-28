<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/terminal/changes.md -->
## 2026-12-28 - Keep standing command watches through a unit stop (senpi#PR)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/command-monitor-source.ts` keeps a persistent watch in the registry for 250 ms after a signal or non-zero exit. Process shutdown can then suspend the watch with its state directory intact. A standalone failure is reported 250 ms later. Successful commands, launch errors and explicit stops still settle immediately.

### Why

- The shell can report its exit before the engine handles the same unit stop. Removing the last watch at that point unlinked the manifest before shutdown could save it. The native PTY reports a non-zero exit code without a signal name.

### Why an extension could not handle it

- The terminal builtin owns the transition that removes the record from the registry and publishes the new snapshot.

### Expected merge conflict zones

- LOW: command monitor settlement and disposal.

<!-- changes-log: packages/coding-agent/src/modes/interactive/changes.md -->
## 2026-12-28 - Let shutdown finish when a terminal read rejects (senpi#PR)

### What changed

- `packages/coding-agent/src/modes/interactive/interactive-mode.ts` gives a pending hangup signal a turn before taking the emergency exit for a rejected terminal write. If shutdown has started, it owns the exit.

### Why

- Emergency exit could interrupt the pending manifest write after the terminal server died.

### Why an extension could not handle it

- Interactive mode owns process exit and the rejection handler.

### Expected merge conflict zones

- LOW: `unhandledRejection` in interactive mode.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- Persistent command monitors can resume after the terminal server and monitor shells are stopped together ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
