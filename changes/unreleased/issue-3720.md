<!-- changes-log: packages/ai/src/utils/changes.md -->
## 2026-12-25 - Provider User-Agent follows configured wire identity (senpi#3720)

### What changed

- `packages/ai/src/utils/pi-user-agent.ts`: `getPiUserAgent()` now renders `getWireIdentity()` instead of hardcoding `pi`, for both Node/Bun and browser fallbacks.

### Why

- Branded distributions that call `setWireIdentity()` (such as `omo`) were bucketed as `pi` on gateways and dashboards because seven provider adapters call `getPiUserAgent()`.

### Why an extension could not handle it

- `getPiUserAgent()` constructs default provider request headers inside `packages/ai` before extensions can observe them.

### Expected merge conflict zones

- LOW: one function body in `packages/ai/src/utils/pi-user-agent.ts`.

<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/compaction/changes.md -->
## 2026-12-25 - Remote Codex compaction headers follow configured wire identity (senpi#3720)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/openai-remote-model.ts`: `createOpenAiRemoteCompactionHeaders()` now uses `getWireIdentity()` for `originator` and `user-agent` instead of hardcoding `senpi`.

### Why

- Keeps remote Codex compaction requests consistent with `openai-codex-responses.ts` and branded wire identity.

### Why an extension could not handle it

- Builtin compaction constructs its own Codex request headers directly.

### Expected merge conflict zones

- LOW: two header lines in `openai-remote-model.ts`.

<!-- changes-log: packages/ai/CHANGELOG.md -->
### Fixed
- Provider `User-Agent` headers now use the configured wire identity (`getWireIdentity()`, defaulting to `senpi`) instead of hardcoding `pi` (fixes [#3720](https://github.com/code-yeongyu/senpi/issues/3720))

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- Remote Codex compaction requests now use the configured wire identity for `originator` and `User-Agent` instead of hardcoding `senpi` (fixes [#3720](https://github.com/code-yeongyu/senpi/issues/3720))
