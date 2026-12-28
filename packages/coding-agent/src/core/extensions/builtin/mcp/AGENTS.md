# packages/coding-agent/src/core/extensions/builtin/mcp

Fork-native MCP client. It stays last in `builtin/index.ts` so its provider-payload tap observes every other builtin's changes. `changes.md` is the fork ledger; every divergence from upstream MCP SDK behavior is recorded there.

## SUBTREES

- `auth/`: OAuth 2.1 with discovery, PKCE S256, RFC 8707 resource binding, and loopback or paste callback. `auth/token-store.ts` keeps tokens at `<agentDir>/mcp-auth/<sha256(serverName \0 serverUrl)>/tokens.json`, directories 0700, files 0600, under a cross-process lock.
- `expose/`: tool naming, exposure policy, registration, search tier and the proxy gateway.
- `modern/`: modern-protocol connections, elicitation forms and URL consent.
- `guard/output-guard.ts`: output size limits and spill files.

## CONFIG

- `config.ts` merges global `<agentDir>/mcp.json`, then Claude `.mcp.json` (only when `importConfigs` includes `"claude"`), then project `.senpi/mcp.json`. Project and Claude files count only in a trusted project.
- Skill sidecars (`skill-server.ts`) and extension declarations (`config-extension.ts`) are further sources. A trusted file entry wins over an extension declaration of the same name.
- Validation is per entry (`config-entries.ts`): a bad entry becomes `state: "invalid"` with a `problem`, and unknown keys are ignored with a diagnostic. Only unparseable JSON in a trusted file or a broken envelope throws `McpConfigValidationError`.
- An entry without `command`, `url` and `type` in a project or Claude file only overrides the exposure fields in `MCP_OVERRIDE_KEYS`; the source and credentials stay the base entry's.
- Nothing in config is ever executed. Strings support `${VAR}` and `${VAR:-default}`, and a trusted file may hold `{"$env": ...}` or `{"$file": ...}` references.
- A whole `env.*` or `headers.*` value starting with `!` makes the entry invalid, because pi would run it. Everywhere else `!` and `$(` are literal text.
- pi's own keys are mapped in `applyPiServerAliases` (`config-normalize.ts`).

## COMMANDS AND TRANSPORT

- `/mcp` lives in `commands.ts`. The shell command `senpi mcp add|remove|list|login|logout` lives in `cli.ts` and is routed from `packages/coding-agent/src/main.ts`; both share `config-edit.ts` and the auth runners.
- `transport.ts` supports stdio and Streamable HTTP. A stdio command is never shell-evaluated, and the child gets an explicit environment.
- Shutdown collects the process tree before closing the transport and then reaps it (`process-tree.ts`), because a root that exits first orphans its descendants.

## TOOL NAMES AND EXPOSURE

- Names are `mcp_<server>_<tool>`, sanitized and capped at 64 characters. A longer name keeps its head plus `_` and a sha256 suffix, and collisions get a hash suffix. `assertMcpToolNames` enforces the shape and uniqueness.
- `direct` registers and activates the tools. `search` registers the full catalog but activates only `directTools`; the shared `tool_search` promotes the rest. `proxy` hides the catalog behind one gateway tool.
- An unset exposure picks `direct` or `search` by catalog size. It never picks `proxy`, which measurably hurt structured output (see `expose/policy.ts`); `proxy` is opt-in per server.

## ATTACH AND CATALOG CHANGES

- Attach is single-flight. `session_start` starts it without blocking first paint, and `before_agent_start` awaits the same promise instead of starting a second attach that would see an empty catalog.
- Attach replays session history (`#rehydrateFromSessionHistory`) so a resumed session's first payload already carries previously promoted tools. The `context` event replays again as a safety net.
- On `list_changed`, added tools enter inactive as a rug-pull defense. Removed tools are dropped and tombstoned, so a stale call fails cleanly (`notifications.ts`).

## ELICITATION

- Legacy and modern connections share the collectors in `modern/elicitation.ts` and `modern/url-elicitation.ts`. Every prompt names the configured server.
- Submit or Open is accept and Decline is decline. Dismissal, Cancel and the timeout are cancel.
- With no human available the request fails with a processing error or terminates locally. Never fabricate a decline.
- Use sequential `ctx.ui` primitives, never `ctx.ui.custom`, which is undefined in RPC mode.
- URL mode is declared only where a host UI can show the consent dialog; private RPC form presenters declare form mode only.
- Origins, human capability and continuation state stay private and request-local.

## TESTS AND DOCS

Tests are in `packages/coding-agent/test/mcp/`. Keep `packages/coding-agent/docs/mcp.md` aligned with the fields in `config-schema.ts`.

## ANTI-PATTERNS

- Widening token or log file permissions.
- Putting raw secrets in config values; use `${ENV_VAR}` or a reference.
- Selecting proxy mode automatically.
- Activating tools from `list_changed` by default; only `directTools` entries may become active immediately.
