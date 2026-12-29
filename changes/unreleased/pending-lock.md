<!-- changes-log: packages/coding-agent/src/modes/rpc/changes.md -->
## 2026-12-29 - The ensure lock is also taken beside the socket (senpi#PR)

### What changed

- `packages/coding-agent/src/modes/rpc/host-ensure-lock.ts`: `acquireHostEnsureLock` takes the lock in the temp directory as before, and then `<socket>.ensure.lock` beside the socket. The holder removes that file before it lets go.
- `packages/coding-agent/src/modes/rpc/host-ensure.ts`: `ensureHost` takes its lock through `acquireHostEnsureLock`, as handoff, `gc` and the endpoint registration already did.

### Why

- The lock lived only in `os.tmpdir()`. Two processes with different temp directories (a systemd service with `PrivateTmp`, a `TMPDIR` per job) both got the lock of one socket, and could start, hand off or remove the same host at once.

### Why an extension could not handle it

- The lock decides who starts the host that extensions run in.

### Expected merge conflict zones

- LOW: `acquireHostEnsureLock`, and the lock block of `ensureHostInKeyRoot`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- Two processes with different temp directories no longer start, hand off or clean up the same RPC host at once ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
