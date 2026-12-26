# anthropic-subscription

Provider that runs turns through the `@anthropic-ai/claude-agent-sdk` subprocess, with multiple OAuth accounts, account affinity, stream-safe failover and resume-first session continuity. Read `changes.md` before changing behavior here.

## NAMES

- The provider id is `anthropic-subscription` (`provider-id.ts`).
- The API id `claude-sdk-oauth` (`api-id.ts`) is a wire identity persisted in user data and matched by prompt-cache and compaction code. It must not follow a provider rename. The builtin id, several entry types and the `SENPI_CLAUDE_SDK_OAUTH_*` variables also keep the old name.
- Legacy provider ids in stored data are still read and migrated once (senpi#1989). A legacy id the user types is rejected with the new id named.

## WHERE TO LOOK

| Task | File |
|---|---|
| Provider registration | `index.ts` |
| `/claude-account` | `account-command.ts` |
| Account slots, blocks and affinity | `accounts.ts`, `account-management.ts`, `affinity.ts` |
| Auth lanes (`oauth-slots`, `config-dir`, `ambient`, `claude-cli`) | `auth-lane.ts`, `auth-attempt.ts`, `auth-environment.ts` |
| Accounts signed in through the Claude CLI's own store | `claude-cli-*.ts` |
| Rotation and block windows | `failover.ts`, `usage-limit-block.ts` |
| Continuity decision (`delta`, `reattach`, `fork`, `flatten`, `bootstrap`) | `session-continuity.ts` |
| Resident sessions | `session-stream.ts`, `session-registry.ts`, `session-registry-pump.ts`, `session-registry-state.ts`, `session-registry-wiring.ts` |
| Questions asked on a fork of the resident session | `session-fork.ts` |
| Restart bindings | `session-binding.ts`, `session-binding-store.ts`, `session-restored-admission.ts` |
| Divergence at `message_end` | `session-commit-boundary.ts`, `session-commit-divergence.ts` |
| Continuity observations | `session-observability.ts` |
| Non-resident streaming and event bridging | `stream.ts`, `stream-events.ts` |
| Query options and settings | `options.ts`, `settings.ts`, `claude-setting-sources.ts` |
| Tools exposed to the SDK | `custom-tools.ts`, `tools.ts` |
| Claude Code executable | `executable.ts` |
| The SDK import | `sdk-boundary.ts` and `sdk-boundary.lazy.ts`, the only place that imports the SDK runtime |

## CONTINUITY INVARIANTS

- Resume first. A live session continues with a delta, a reattach or a fork. Re-sending the whole history (`flatten`) is only for a senpi compaction, a divergence with no safe assistant boundary, a switch to an account whose transcript root is not shared (the `config-dir` lane, senpi#2891), or a changed text of a tool that was added mid-conversation (senpi#9761).
- A persisted restart reattaches only when the private sidecar, session marker, committed assistant, sent prefix and SDK transcript agree. A changed model flattens it. A changed prompt or toolset reattaches with that reason (oh-my-openagent#7884), and so does a changed account on a shared-root lane (senpi#1432).
- The SDK ledger is authoritative for divergence, decided at the `message_end` commit boundary. A result-only turn is a supported shape, not a divergence.
- The fork point is the last assistant boundary strictly before the divergence. When a live answer calls tools, that boundary is its last host denial row, not the assistant row (senpi#6700).
- A turn that was sent but never answered stays in Claude Code's transcript. The next request forks before it, whatever it carries: the same turn, that turn plus a reminder, or another message (senpi#9533).
- A non-fork reattach passes `resume` and must omit `sessionId`, because the SDK rejects the pair. A fork adds `resumeSessionAt` and `forkSession`.
- An SDK session id is resumable only after the SDK acknowledged it. An unconfirmed id cold-seeds, and an id Claude Code reports missing is forgotten, never retried.
- A restart binding is judged against the branch: only entries the model can see retire it. `custom` ledger records never do (oh-my-openagent#7925).
- An abort never taints or flattens. The `interrupt()` receipt decides whether the resident process is kept.
- Every main turn emits exactly one continuity observation. TUI notices are only for degradations.
- `resumeMode: "off"` or `SENPI_CLAUDE_SDK_OAUTH_RESUME=off` turns resuming off for every turn.

## PROMPT AND TOOL INVARIANTS

- The fingerprint hashes the system prompt verbatim. The generated prompt carries no date or cwd (senpi#2093); keep it that way, or every midnight rollover re-fingerprints the session.
- Bump `HOST_TOOL_POLICY_FINGERPRINT` in `tools.ts` when tool-denial copy or hooks change, so resident sessions do not keep the old reason.
- senpi tools are exposed as an SDK MCP server but always denied on the SDK side; senpi executes them.
- `full` (default) and `override` prompt modes load no Claude setting sources, so CLAUDE.md is not injected twice. The CLI still prepends its own preamble: `full` means senpi's prompt arrives intact, not alone. `preset-append` is deprecated.
- Claude Code records the first prompt and the tool descriptions in its transcript and ignores different ones on resume (senpi#9641). The record also lets it announce an added tool at the end of the conversation, which keeps the cached prefix (senpi#9761). `session-prompt-record.ts` tracks what the record holds. A query leaves it on only while every text in it is current, and passes `snapshot: false` from the first change on. It is never on where Claude Code records a text that senpi does not give: preset mode, setting sources, claude.ai connectors.
- `snapshot: false` does not replace the text of a tool that was announced later. Only a new transcript does.
- `prompt-directive-dedupe.ts` collapses repeated `<ultrawork-mode>` blocks in re-sent history and never mutates `context.messages`.

## ACCOUNTS, ENVIRONMENT AND PROCESSES

- Setting precedence is environment, then project, then global, then default.
- Every lane strips all `SENPI_*` variables and the host's API and gateway credentials from the subprocess environment. Names are compared case-insensitively because Windows is.
- A subscription-limit response is an account-failover condition, not a terminal error.
- A session prefers the account its transcript lives under. A transient failure retries that account and never rotates or blocks it (senpi#3466).
- Idle resident processes are capped per senpi process (`SENPI_CLAUDE_SDK_OAUTH_MAX_IDLE_SESSIONS`) and retire after a timeout; a child session releases its process when its run settles. In-flight sessions are never evicted (senpi#5689).

## TESTS

`packages/coding-agent/test/anthropic-subscription-*.test.ts` plus regressions. Keep edited test files under 250 lines of code.

Record every behavior change for `changes.md` with its expected merge conflict zones, as a change fragment (see the root `AGENTS.md`).
