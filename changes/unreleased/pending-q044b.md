<!-- changes-log: packages/coding-agent/src/core/changes.md -->
## 2026-12-28 - Say in an interrupted call's result that its command still runs (#PR)

### What changed

- `packages/coding-agent/src/core/session-spawn-attestation.ts` records the short command and the exact kernel start of the shell and of its engine for foreground shells, and finds the ones that outlived their engine.
- `packages/coding-agent/src/core/lifecycle-session-binding.ts` writes that into the result of the interrupted call when a session is opened again whose last answer had called a tool. The results of calls that several interrupted deliveries left open are now written after all of their `interrupted-run` entries.

### Why

- The spawner can die before its exit listener runs. Its child may still run under another parent, and the model could start the same deployment a second time.

### Why an extension could not handle it

- The core owns the spawn record and writes the results of interrupted calls while it restores a session.

### Expected merge conflict zones

- LOW: `writeRecord` in `packages/coding-agent/src/core/session-spawn-attestation.ts`; `recover` and `recordInterruptedTools` in `packages/coding-agent/src/core/lifecycle-session-binding.ts`.

<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/terminal/changes.md -->
## 2026-12-28 - Mark foreground commands in the spawn record (#PR)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/bash.ts` and `packages/coding-agent/src/core/extensions/builtin/terminal/tools/spawn.ts` identify foreground launches before releasing the shell.

### Why

- Only a command that a call waits for belongs to an interrupted call. Background sessions and monitors have their own records.

### Why an extension could not handle it

- This is the terminal builtin itself. It owns the foreground launch and the gate before the command starts.

### Expected merge conflict zones

- LOW: foreground spawn options.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- On Linux and macOS, a session opened again after its engine was killed tells the model which foreground bash command still runs, without stopping it ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
