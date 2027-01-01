# packages/coding-agent/src/core

Session runtime, model/provider stack, session persistence, settings, resources. `tools/`, `extensions/`, `dynamic-prompt/`, `compaction/`, `export-html/` and `retry-fallback/` have their own AGENTS.md. Reach for the extension API before adding anything here.

## HOTSPOTS

| File | Owns |
|---|---|
| `agent-session.ts` | `AgentSession`: prompt/steer/follow-up, tool registry, compaction admission/recovery, retry/fallback, abort provenance, navigation, extension binding |
| `package-manager.ts` | `DefaultPackageManager`: install/update/remove, source parsing, git/npm, resource precedence |
| `settings-manager.ts` | Layered global/project settings, JSONC, locking, queued writes, migrations |
| `session-manager.ts` | Append-only JSONL entry stream, version-3 migrations, branching, labels, bounded header scans |
| `resource-loader.ts` | `DefaultResourceLoader`: extension/hook/prompt/skill/theme discovery, precedence, generated shims |
| `model-resolver.ts` | Scope parsing, minimatch narrowing, Cursor legacy aliases, ambiguity diagnostics, CLI/initial/session selection |
| `model-runtime.ts` | `ModelRuntime`: provider catalog composition, auth, refresh, availability snapshots, streaming |
| `auth-storage.ts` | `AuthStorage` + file/read-only/in-memory backends; lock-backed JSON, 0600 credentials |

`ModelRegistry` (`model-registry.ts`) is a synchronous compatibility facade over `ModelRuntime` — not a second implementation.

## WHERE TO LOOK

| Task | File |
|---|---|
| Session lifecycle / turn execution | `agent-session.ts` |
| New/switch/fork/import session | `agent-session-runtime.ts` (`createAgentSessionRuntime`) |
| Wire services into a session | `agent-session-services.ts` |
| Model selection / scope resolution | `model-resolver.ts` |
| Provider auth composition | `provider-composer.ts`, `provider-api-key-auth.ts`, `provider-header-auth.ts` |
| Credential storage | `auth-storage.ts` |
| Session persistence / branching | `session-manager.ts` |
| Settings read/write | `settings-manager.ts` |
| Bash execution (local or injected remote ops) | `bash-executor.ts` |
| Skill discovery + prompt formatting | `skills.ts` |
| Keybinding config + migration | `keybindings.ts` |
| Transport message conversion / image elision | `messages.ts` |

## CONVENTIONS

- **Layering is explicit**: services → runtime/session lifecycle → `AgentSession`. Dependency injection through option interfaces and factories, never global construction.
- **Session state is event-driven**: typed discriminated event unions, abort signals, queues, barriers, deferred settlement. No polling.
- **Provider/auth availability is capability-derived** — enumerate compatibility providers and inspect credentials/env; never hard-code availability from UI names.
- **Persistence is lock-backed**: credentials, settings, trust and session files are written under locks, with revision checks and atomic replaces. Settings writes are queued with self-write tracking.
- Take file locks through `file-lock.ts`, the only module that may reference `proper-lockfile`; `test/proper-lockfile-reference-guard.test.ts` enforces it. A holder that loses its lock must stop, so pass `onLost` and assert the lock is held before each write.
- **Branding propagates via `SENPI_BRAND`.** `scrubBrandFromEnvironment()` (`brand.ts`) deletes only that variable, and only from `process.env`. A `Bun.spawn` or `Bun.spawnSync` child started without an explicit `env` still sees the original value, and the `*_CODING_AGENT_DIR` variables are not scrubbed at all.
- Never rely on the scrub to keep brand or agent-dir state out of subprocesses; pass an explicit sanitized `env` at spawn where that matters.
- Bash output is sanitized (ANSI/binary), bounded, and spilled to a temp file when truncated. Preserve abort-signal and chunk callbacks.

## ANTI-PATTERNS

- Implementing an extension-capable feature here instead of `extensions/builtin/`.
- Mutating credentials through `ReadOnlyAuthStorage` (mutators throw by design) or bypassing lock/revision handling in the file backend.
- Assuming a session operation owns terminal state during compaction/retry/abort — ownership, deferred queues, epochs, and provenance exist to prevent duplicate transitions.
- Relying on the deprecated `usesCallbackServer` field in `provider-composer.ts` for authentication; it is retained only for extension-source compatibility.
- Dropping legacy Cursor model aliases or model compatibility flags when touching resolution paths.

## NOTES

- `changes.md` is the fork ledger for this directory. It is very long: search it for the file you are changing and read those dated sections.
- `output-guard.ts` holds process-global mutable stdio state with retry/backpressure timing; treat it as a process-wide singleton, not a helper.
- `session-summary-lru.ts` / `session-summary-cache.ts` enforce byte budgets; summary regeneration is not free.
