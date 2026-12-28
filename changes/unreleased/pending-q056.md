<!-- changes-log: packages/coding-agent/src/modes/rpc/changes.md -->
## 2026-12-28 - Keep the host supervisor within the caller's Linux limits

### What changed

- `packages/coding-agent/src/modes/rpc/host-unit-placement.ts` uses the caller's user slice and smallest memory cap for the probe and supervisor. Outside the user manager, a non-lingering user keeps the original unit.

### Why

- A new scope could escape a memory cap or end a pinned host at logout.

### Why an extension could not handle it

- The engine chooses the supervisor's unit before the host loads extensions.

### Expected merge conflict zones

- LOW: the placement probe and scope arguments in `host-unit-placement.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- Linux RPC hosts keep the caller's user slice and memory limit and avoid moving into a user manager that stops at logout.
