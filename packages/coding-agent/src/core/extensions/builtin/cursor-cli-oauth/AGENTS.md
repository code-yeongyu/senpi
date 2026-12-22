# cursor-cli-oauth

Fallback provider lane that runs turns through the official `cursor-agent` CLI in print mode. The native `cursor` provider is the primary way to use Cursor. This lane is for when the native transport fails or Cursor's own harness is explicitly wanted, and it never replaces or modifies the native provider. Read `changes.md` before changing behavior here.

## WHERE TO LOOK

| Task | File |
|---|---|
| Registration and per-turn wiring | `index.ts` |
| Whether the lane is usable (`assessConfiguration`, `isCursorCliOauthLaneEnabled`), login, import | `oauth-login.ts` |
| Settings and `SENPI_CURSOR_CLI_OAUTH_*` overrides | `settings.ts` |
| Child environment for every spawn | `environment.ts` |
| Executable resolution and version probe | `executable.ts` |
| Account slots, selection, rotation | `accounts.ts`, `affinity.ts`, `failover.ts` |
| Copying the native Cursor credential | `native-bootstrap.ts` |
| Per-account HOME and `auth.json` | `home-store.ts` |
| Turn path and usage reporting | `stream.ts` |
| Chat resume, fresh chats, context recap | `session-router.ts` |
| Force, sandbox and deny-list policy | `guardrails.ts` |
| Argv, model string, process lifecycle, output parsing | `spawn-args.ts`, `spawn-model.ts`, `transport.ts`, `stream-parser.ts` |
| Error kinds and the reported provider diagnostic | `errors.ts`, `provider-diagnostic.ts` |
| Model catalog | `models.ts`, `models-probe.ts`, `catalog-refresh.ts` |
| `/cursor-account`, status, shutdown teardown | `account-command.ts`, `diagnostics.ts` |

## OPT-IN AND CREDENTIALS

- `cursorCliOauthProvider.enabled` defaults to false, so a logged-in host `cursor-agent` alone never enables the lane or copies a credential.
- An explicit `enabled: false` (settings or `SENPI_CURSOR_CLI_OAUTH_ENABLED=0`) is a kill switch and wins over stored accounts. With the flag merely absent, stored accounts keep the lane available, because the login or import that created them was the opt-in.
- `isCursorCliOauthLaneEnabled` is the single rule. Availability, the turn path and the bootstrap gate must keep sharing it.
- Auth is file-store only: one sandboxed HOME per account with `AGENT_CLI_CREDENTIAL_STORE=file`, credential files 0600 inside 0700 directories, and sentinel values in the top-level credential fields. There is no ambient request lane.
- When the lane is enabled, `cursor-agent` resolves and no managed account exists, the bootstrap copies senpi's stored native `cursor` credential into one managed slot. It never modifies the source, overwrites an existing credential, or acknowledges force execution.
- Reading the user's desktop store or keychain happens only through `/cursor-account import local`. Never set `CURSOR_API_KEY` and never write the system keychain.
- `home-store.ts` never deletes an account HOME, because the account's chats live there. Keep its path-traversal checks, and read back refresh tokens the CLI rotated after each run.
- Log byte lengths, never token values.

## SPAWNING

- Do not spawn `cursor-agent` unless the lane is `configured`. Registration itself never blocks on the executable.
- Every spawn (turn, `models`, `--version`) uses `cursorAgentEnvironment`, never an inherited `process.env`. Besides leaking secrets, `SSH_*` markers make the CLI open a blocking keychain dialog on macOS (senpi#1722).
- Children run in their own process group and are killed by tracked pid only, never by name (senpi#823). Deferred continuations are fenced per extension generation (senpi#866).
- The prompt travels as one argv element, so prompts over `MAX_CURSOR_CLI_PROMPT_BYTES` are rejected before spawning.
- Rewrite `auth.json` and the deny list immediately before each spawn, because the CLI rewrites its own files during a run.

## EXECUTION AND CONTEXT

- The CLI runs its own tools without senpi approval. `--force` requires an explicit `noApprovalAcknowledgedAt`, and plan mode never forces.
- Deny entries are exact full commands; entries containing globs are dropped with a warning.
- Provider tool frames never enter assistant text or become senpi tool calls.
- senpi owns the context. `usage.input` is senpi's own estimate, `usage.output` is the CLI's output tokens, and the cache and total fields stay 0. The CLI's own input and cache numbers go only into the `cursor_cli_oauth_cli_usage` diagnostic, because feeding them to compaction would mislead it.
- Do not register a `session_compact` handler here or change compaction for this lane.
- Chats are private to one account's HOME. A failover starts a fresh chat with a visible notice and never transfers context, and it retries only before any assistant text was shown.
- A model switch resumes the chat with a one-turn context recap.
- `CURSOR_CONTEXT_OVERFLOW_WORDINGS` is empty because no real wording has been observed, so `context_overflow` never matches yet. Add only wording seen from the real CLI.

## TESTS

`packages/coding-agent/test/cursor-cli-oauth/` uses the hermetic `test/fixtures/fake-cursor-agent.mjs` through `SENPI_CURSOR_CLI_OAUTH_EXECUTABLE`, so no test needs the real binary, network or credentials. Real-CLI probes are run by hand from `.agents/skills/senpi-qa/scripts/probes/cursor-cli/`.

Record every behavior change for `changes.md` with its expected merge conflict zones, as a change fragment (see the root `AGENTS.md`).
