# packages/pty

`@earendil-works/pi-pty` is the TypeScript PTY facade: native loader, sessions, detached registry, headless screen, and non-PTY pipe fallback.

## STRUCTURE

```text
src/index.ts                     Public barrel ("./screen", "./registry" and "./native" are separate exports)
src/loader.ts                    Native prebuild discovery and ABI checks (native-loader.ts re-exports it)
src/session.ts                   Public session lifecycle
src/session-native.ts            Native backend adapter
src/session-bun.ts               Bun terminal backend, only under Bun with SENPI_BUN_TERMINAL=1
src/pipe-fallback.ts             child_process fallback when native is absent
src/session-exit.ts              Exit settlement helpers
src/process-tree.ts              Process-group termination and leftover groups
src/process-descendants.ts       Descendant snapshots for children that left the group
runtime/windows-process-tree.mjs Windows tree kill shared with QA scripts
src/registry*.ts                 Session registry and detached ownership
src/screen.ts                    Headless terminal screen state
src/quarantine.ts                macOS quarantine detection for prebuilds
native/prebuilds/                Native binaries; only darwin-arm64 is checked in
native/check-prebuild-fresh.mjs  Prebuild freshness gate
test/fixtures/*.mjs              Native-addon child processes for callback/worker races
```

## INVARIANTS

- The native ABI constant is intentionally independent of package CalVer. Keep it aligned with `crates/senpi-pty` exports.
- macOS quarantine is probed via `xattr -p` before loading a prebuild. Detection must never clear the attribute; an unreadable attribute is non-rejecting. Only an unmarked result is remembered, and only while the file is unchanged (ctime, not mtime), has no `._` file beside it and did not change in the last 2 s.
- Unsupported or missing native bindings select the pipe fallback with a diagnostic; fallback behavior must never be presented as a real PTY.
- Exit notification settles exactly once across native exit, child exit, startup failure, kill, and disposal races.
- `kill()` is idempotent per delivered signal but never blocks an escalation: a stronger signal (SIGKILL after SIGTERM) must still reach the backend. Stop paths (`TerminalSession.terminate()`, `SessionRegistry.stop()`/`teardown()`, detached-child cleanup) escalate TERM -> bounded grace -> KILL, and detached-child cleanup owns the full process tree.
- Stop a running command with `killTree()` or `terminate()`, not `kill()` alone: `kill()` signals only the backend's own target and misses children that left the process group (`timeout`, `setsid`, daemons).
- Bound retained raw output/tails; persistent sessions must not grow memory without limit.
- Registry IDs, detached process metadata, stop, and removal remain explicit. The current registry has no caller-authorization model; do not claim owner isolation without adding one.

## VALIDATION

- Run `bun run test` from this package.
- Run `bun run check:prebuild` on a darwin-arm64 machine when native artifacts or ABI loading changes; `crates/senpi-pty/AGENTS.md` covers refreshing the prebuild.
- Lifecycle changes need focused race tests for exactly-once exit, idempotent kill, and process-tree cleanup.
- Run root `bun run check` for repository integration.
