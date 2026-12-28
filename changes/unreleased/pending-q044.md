<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/terminal/changes.md -->
## 2026-12-28 - Warn on resume about surviving foreground commands (#PR)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash.ts` and `packages/coding-agent/src/core/extensions/builtin/terminal/tools/spawn.ts` identify foreground launches before releasing the shell.
- `packages/coding-agent/src/core/extensions/builtin/terminal/extension.ts` registers `packages/coding-agent/src/core/extensions/builtin/terminal/restore-foreground.ts` to add the live command, pid, group and stop guidance to the interrupted request, not the saved transcript.

### Why

- An aborted tool result after an engine crash does not mean the command stopped. Repeating it may duplicate a deployment.

### Why an extension could not handle it

- This is the terminal builtin itself. It owns the foreground launch and the gate before the command starts.

### Expected merge conflict zones

- LOW: foreground spawn options and terminal event registration.

<!-- changes-log: packages/coding-agent/src/core/changes.md -->
## 2026-12-28 - Reuse the session spawn record for interrupted bash calls (#PR)

### What changed

- `packages/coding-agent/src/core/session-spawn-attestation.ts` records the group, short command and exact kernel start for foreground shells and checks for live matches by session.

### Why

- The spawner can die before its exit listener runs. Its child may still run under another parent.

### Why an extension could not handle it

- The core owns the existing atomic record and its removal on exit.

### Expected merge conflict zones

- LOW: `writeRecord` and release in `packages/coding-agent/src/core/session-spawn-attestation.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- Resuming an interrupted run warns the model when a foreground bash command is still running, without stopping or repeating it ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
