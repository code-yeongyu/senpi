<!-- changes-log: changes.md -->
## 2026-12-22 - A Windows stop reports when it could not account for a session's programs (senpi#9454)

### What changed

- `packages/pty/runtime/windows-process-tree.mjs`, `packages/pty/runtime/windows-process-tree.d.mts`: with a recorded root identity, `windowsTreeKillArgs()` and its async twin return `undefined` for a listing that failed or named a protected process. `[]` now means only that there is no descendant.
- `packages/pty/src/process-tree.ts`: `terminateWindowsTree()` resolves whether the listing was read and every proven descendant was handed to a started `taskkill`. It used to return a note at once.
- `packages/pty/src/pipe-fallback.ts`, `packages/pty/src/session-types.ts`, `packages/pty/src/session.ts`, `packages/pty/src/session-exit.ts`: that answer is `programsEnded()` on the backend handle and `programsMayRemain` on the session. Other backends and platforms never set it.
- `packages/pty/src/registry.ts`, `packages/pty/src/registry-session.ts`, `packages/pty/src/registry-types.ts`: a stop waits for the answer and for the exit inside the same grace (5 s, then 1 s after a forced stop). No limit changed.
- `specs/tla/windows-stop-report.tla.ts`, `specs/tla/manifest.json`, `specs/tla/MUTATIONS.md`: the model of that stop, checked for deadlock too.

### Why

- An unreadable identity, a failed listing and a `taskkill` that did not start all looked like success, so `kill_bash` answered a bare "Killed" while the programs kept running.

### Why an extension could not handle it

- The process lookup and its outcome are internal to the PTY package.

### Expected merge conflict zones

- LOW: `packages/pty` is fork-owned; `specs/tla/manifest.json` where another model is added at the same place.

<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/terminal/changes.md -->
## 2026-12-22 - kill_bash says when a session's programs may still be running (senpi#9454)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/terminal/tools/kill-bash.ts`: when a stop could not account for a session's programs, the answer names the shell's process id and the command that was run, and says programs may still be running.
- `packages/coding-agent/src/core/extensions/builtin/terminal/stop-all.ts`: returns those sessions, so `all: true` gets one line for each.
- `packages/coding-agent/src/core/extensions/builtin/terminal/runtime-session.ts`, `packages/coding-agent/src/core/extensions/builtin/terminal/tools/spawn.ts`: a session keeps the requested command, because its own command is the shell.

### Why

- The model took "Killed bash_1." as proof that a dev server or build was gone.

### Why an extension could not handle it

- `kill_bash` is this builtin's tool.

### Expected merge conflict zones

- LOW: the last lines of `execute` in `kill-bash.ts` and the return value of `stopAllTerminalWork`.

<!-- changes-log: scripts/changes.md -->
## 2026-12-22 - Faults for the Windows stop report model (senpi#9454)

### What changed

- `scripts/check-tla-mutations.mjs`: nine faults for `windows-stop-report`, each tied to the invariant it breaks.
- `scripts/windows-process-tree.test.mjs`: an identified root's unknown tree is `undefined`, not an empty list.

### Why

- The stop can only be honest when "nothing left" and "could not find out" differ.

### Why an extension could not handle it

- Repository validation scripts.

### Expected merge conflict zones

- LOW: `scripts/check-tla-mutations.mjs` where another model's faults are added.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- `kill_bash` on Windows without the native PTY module now says that programs may still be running, with the shell's process id and the command, when senpi could not look for or end what the session started ([#9454](https://github.com/code-yeongyu/senpi/issues/9454))
