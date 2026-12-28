<!-- changes-log: packages/coding-agent/src/core/changes.md -->
## 2026-12-28 - No tool starts in a run the session file did not save

### What changed

- `packages/coding-agent/src/core/agent-session.ts`: `preflightToolCall` blocks a tool call once a message of the current run was refused by the session file, and the `finishTurn` hook ends the run after that turn instead of asking the model again.
- `packages/coding-agent/src/core/transcript-write-failures.ts`: `current`, the run's first refused write.

### Why

- On a full disk the run went on: tools ran whose calls or results were in no file. After space was back, `--continue` showed the model the older history and it ran the same tools a second time. The call that was running when the disk filled is in the file, so a resume reports it as interrupted.

### Why an extension could not handle it

- The refused write and the queue that orders it before the next tool call are private to `AgentSession`.

### Expected merge conflict zones

- LOW: the end of the queue wait in `preflightToolCall`, and the decision lines in `_installAgentBoundaryHooks`.

<!-- changes-log: packages/coding-agent/src/modes/interactive/changes.md -->
## 2026-12-28 - The unsaved-turn warning says that no further tool runs

### What changed

- `packages/coding-agent/src/modes/interactive/interactive-mode.ts`: one sentence in the `transcript_write_failed` warning.

### Why

- The run now stops there, and the person should know why.

### Why an extension could not handle it

- The warning is made by the interactive mode's own event switch.

### Expected merge conflict zones

- LOW: the `transcript_write_failed` case.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- When a full disk (or any refused write) keeps a turn out of the session file, the run stops before the next tool instead of running steps that a resumed session would repeat ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
