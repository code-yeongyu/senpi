<!-- changes-log: packages/coding-agent/src/modes/rpc/changes.md -->
## 2026-12-28 - A handover keeps a parked session held by the endpoint's own generations (senpi#XXXX)

### What changed

- `packages/coding-agent/src/core/session-holder-records.ts`: `liveHolders` re-reads a holder record that changed or moved aside to `.asked` between the identity probe and its read, and after repeated changes still reports the holder with its pid but no endpoint labels, so a live holder is never missing.
- `packages/coding-agent/src/modes/rpc/host-reservations.ts`: the endpoint generation's live holder pids (`daemonHolderPids`) are one exported source, shared by `createSessionPathReservations.holderPids` and the successor's parked reopen.
- `packages/coding-agent/src/modes/rpc/host-handover-reopen.ts`: `reopenOne` passes the family pids to `heldByStandaloneProcess`, so a draining predecessor's holder keeps the park and waits on `session_path_in_use`; a real standalone terminal still drops the park, and a reused pid is not family.

### Why

- During a host change under load the successor read a predecessor holder record that its drain had just removed; `liveHolders` reported it without `host_instance`, and `reopenOne` took the predecessor for a standalone terminal and cleared the park, losing the session from the list and its unfinished work.

### Why an extension could not handle it

- The host owns the handover park and the session holder check before extensions load their sessions.

### Expected merge conflict zones

- LOW: `reopenOne` in `host-handover-reopen.ts` and the extracted `daemonHolderPids` in `host-reservations.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- After an update on a busy computer, a session no longer disappears from the list ([#XXXX](https://github.com/code-yeongyu/senpi/pull/XXXX))

