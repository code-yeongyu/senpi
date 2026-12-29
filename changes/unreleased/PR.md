<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/terminal/changes.md -->
## 2026-12-29 - A restored monitor's process is saved before its command runs, and known by the kernel's start stamp (senpi#PR)

### What changed

- `tools/spawn.ts`, `durable-command.ts`, `restore-handlers.ts`: a restored command waits behind the go-line until its new process is in the manifest (`beforeRun`, `recordRespawn`).
- `terminal-manifest.ts`, `restore-session.ts`, `restore.ts`: while a restore is undecided, a write also keeps the entries that are not re-adopted yet, with the time the session was last seen.
- `manager.ts`, `runtime-session.ts`, `process-identity.ts`, `terminal-manifest-parse.ts`, `orphan-reaper.ts`: the saved process carries the kernel's start stamp (`exactStart`). Where the stamp can be read it decides alone whether the pid is still that process. A record without one is compared by its boot and start instants, as before.

### Why

- An engine that died again within the 2 s grace window left shells that no manifest named, and the next start ran one more copy of each. A wall clock set by more than 2 s made every saved shell unrecognisable, with the same result.

### Why an extension could not handle it

- This is the built-in terminal extension.

### Expected merge conflict zones

- LOW: `#persist` in `terminal-manifest.ts`, `confirmOwner` in `orphan-reaper.ts`, the go-line in `tools/spawn.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- A persistent command monitor no longer runs twice after a crash loop or a changed system clock ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
