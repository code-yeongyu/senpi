<!-- changes-log: packages/coding-agent/src/core/changes.md -->
## 2026-12-28 - Recover the refresh lock of a stopped process (#PR)

### What changed

- `packages/coding-agent/src/core/auth-storage.ts` keeps the per-account lock and heartbeat but checks ownership before reclaiming a refresh lock.
- `packages/coding-agent/src/core/file-lock.ts` accepts an optional owner record builder. `packages/coding-agent/src/core/oauth-refresh-lock.ts` binds the record to the lock directory, boot, PID namespace and exact process start and rechecks it under the short store lock.

### Why

- A process killed while waiting for a provider left every waiter blocked for 30 seconds. Conversely, an old heartbeat alone does not prove that the process died.

### Why an extension could not handle it

- The file-backed credential store acquires and releases the lock below the provider and extension APIs.

### Expected merge conflict zones

- LOW: `acquireLockAsync` in `packages/coding-agent/src/core/auth-storage.ts` and the owner write in `packages/coding-agent/src/core/file-lock.ts`.

<!-- changes-log: packages/ai/src/auth/changes.md -->
## 2026-12-28 - Explain an interrupted OAuth renewal and retire the refused sign-in (#PR)

### What changed

- `packages/ai/src/auth/oauth-refresh.ts` records an in-progress exchange for the account before contacting its provider and clears it in the write of the replacement.
- `packages/ai/src/auth/refused-refresh.ts` retires the matching sign-in when a retry after interruption is refused.

### Why

- A provider may already have rotated the token before the process could save it. Retrying the same grant in each process cannot recover that answer.

### Why an extension could not handle it

- Request and catalog refresh share this exchange and its compare-and-swap, outside any one provider adapter.

### Expected merge conflict zones

- LOW: `exchangeAndStore` in `packages/ai/src/auth/oauth-refresh.ts` and `forgetRefusedRefresh` in `packages/ai/src/auth/refused-refresh.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- A shared login no longer waits 30 seconds for a renewal process known to have died on the same system ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))

<!-- changes-log: packages/ai/CHANGELOG.md -->
### Fixed
- If a provider refuses a grant after an interrupted renewal, the error names the account and explains how to sign in again instead of retrying that grant on every request ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
