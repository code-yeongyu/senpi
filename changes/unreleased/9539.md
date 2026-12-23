<!-- changes-log: packages/coding-agent/src/core/changes.md -->
## 2026-12-23 - A session's shell no longer sees its host's internal variables (senpi#5635)

### What changed

- `packages/coding-agent/src/core/engine-only-env.ts`: `agentChildEnvironmentOf` returns every host hand-off name as `undefined` instead of leaving it out, as it already does for the engine-only names.

### Why

- A terminal session lays the environment it is given over the process's own, so a name that was only missing came back. The `bash` tool of a session on an RPC host with many sessions still saw the host's instance id, generation, daemon directory and socket secret path.

### Why an extension could not handle it

- The host's child environment is built below the extension API.

### Expected merge conflict zones

- LOW: `agentChildEnvironmentOf` in `engine-only-env.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed

- Commands a session runs on an RPC host no longer see that host's internal `SENPI_RPC_*` variables ([#5635](https://github.com/code-yeongyu/senpi/issues/5635))
