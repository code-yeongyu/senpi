<!-- changes-log: packages/senpi-codemode/changes.md -->
## 2026-12-20 - Close eval kernels when the last wake notification fails

### What changed

- `packages/senpi-codemode/src/index.ts` clears the active context and awaits manager disposal even if detached cell cleanup rejects.

### Why

- Bare `AgentSession.dispose()` can retire the host before the final wake notification. Its rejection left the JavaScript worker, Python process and bridge listening after shutdown.

### Why an extension could not handle it

- Only codemode owns the session manager that closes the kernels and bridge.

### Expected merge conflict zones

- LOW: `dropRuntime` in `packages/senpi-codemode/src/index.ts`.

<!-- changes-log: packages/senpi-codemode/CHANGELOG.md -->
### Fixed
- Disposing an agent session after a JavaScript or Python eval no longer keeps Node running when the final wake notification fails.
