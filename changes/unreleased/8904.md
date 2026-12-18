<!-- changes-log: packages/coding-agent/src/core/changes.md -->
## 2026-12-18 - Only a session manager's own transcript writer defers its appends (oh-my-openagent#17070)

### What changed

- `packages/coding-agent/src/core/session-file-lock.ts`: in-process transcript writers register under an owner. `withTranscriptLock` takes `{ owner, afterOwner }` in place of `afterThisProcess`, and `lockTranscript(path, owner)` throws `TranscriptHeldInProcess` only while a writer of that same owner holds the lock. An ownerless holder registers nothing.
- `packages/coding-agent/src/core/session-manager.ts`: the first header write and the header adoption hold the lock as `{ owner: this }`; `_persist` asks with `lockTranscript(sessionFile, this)`.
- `packages/coding-agent/src/core/session-deferred-append.ts`: `DeferredAppends` takes its manager as owner and waits only for that manager's writers.

### Why

- #8895 treated any asynchronous lock holder in the process as the appending manager's own. A second manager (through an alias or an adoption across a short write) and a bare holder were then deferred instead of refused, which broke the 8483 live-transcript exclusion tests. Deferral is now limited to the exact writer identity.

### Why an extension could not handle it

- The lock and append ordering live in the session manager.

### Expected merge conflict zones

- LOW: `withTranscriptLock` and `lockTranscript` signatures in `session-file-lock.ts`.
