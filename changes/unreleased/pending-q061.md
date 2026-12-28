<!-- changes-log: packages/senpi-codemode/changes.md -->
## 2026-12-29 - Ending a cell's programs needs no ps on Linux (senpi#PR)

### What changed

- `src/kernels/js/process-tree.js`, `src/kernels/js/process-tree-host.ts`: on Linux the process table, the zombies and the agent's own process group are read from `/proc`. Elsewhere one `ps` listing answers all three.
- `src/kernels/js/permission-runtime.js`: hands the cleanup a reader that can open `/proc` and `/proc/<pid>/stat` and nothing else.

### Why

- `debian-slim`, `node-slim` and similar images have no `ps`. Its missing answer read as "no children", so the programs of a stopped cell stayed alive without a word.

### Why an extension could not handle it

- The kernel worker ends its own programs.

### Expected merge conflict zones

- LOW: the process-table helpers of both twins.

<!-- changes-log: packages/coding-agent/src/changes.md -->
## 2026-12-29 - Process look-ups on Linux read /proc (senpi#PR)

### What changed

- `packages/coding-agent/src/utils/process-identity.ts`: the start time of a Linux process comes from `/proc`, in the form `ps` printed.
- `packages/coding-agent/src/core/extensions/builtin/mcp/process-tree.ts`, `packages/coding-agent/src/modes/rpc/tool-child/group-ownership.ts`: the children of an MCP server and the engine's own process group come from there too.

### Why

- Without `pgrep` the server behind an `npx` launcher outlived its connection. Without `ps` a tool child's groups were never swept and no process start could be read.

### Why an extension could not handle it

- Host, tool child and MCP process lifecycle belong to the engine.

### Expected merge conflict zones

- LOW: `readProcessIdentity`, `processIsRunning` and `kernelZombieState` in `process-identity.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- On a Linux image without `ps` and `pgrep`, stopping an eval cell or closing an MCP server now ends the programs they started ([#PR](https://github.com/code-yeongyu/senpi/pull/PR)).
