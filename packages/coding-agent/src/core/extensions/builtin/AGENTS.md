# packages/coding-agent/src/core/extensions/builtin

In-tree extensions. `index.ts` (`builtinExtensions`) is the only authority on which ones exist and in what order; its comments explain each placement. Do not copy registration numbers into prose.

## FINDING AN EXTENSION

An extension with id `<id>` lives in `<id>/` or `<id>.ts`, except:

| ID | Path |
|---|---|
| `todowrite` | `todotools/` |
| `claude-sdk-oauth` | `anthropic-subscription/` (the provider it registers is `anthropic-subscription`) |

Extensions whose name does not say what they own:

| ID | Role |
|---|---|
| `loop-guard` | Reminds on, then blocks, identical repeated tool calls; similar and cyclic loops stay advisory. Unrelated to `loop` |
| `moved-path-guard` | Refuses writes and commands naming a path the desktop app moved with its data home, and exports `resolveMovedPath` (senpi#2898) |
| `kill-guard` | Refuses unsafe process signals before hooks or permission prompts run |
| `credential-proxy` | Withholds the credentials global settings declare from tool children and proxies them (senpi#6820) |
| `imagegen`, `openai-image-gen` | The client-side image tool with its bundled `skill/`, and the OpenAI-native injector that follows it |
| `tool-pair-guard` | Repairs orphaned tool_use/tool_result pairs in outgoing payloads |
| `ttsr` | Stream rules (collapse, control-token leak): abort, remediate, retry |
| `loop`, `schedule` | In-process recurring prompts, and durable prompts stored as job files |
| `account`, `gpt-account` | Provider-neutral `/account`, and the ChatGPT subscription account command |
| `config-reload` | Watches trusted config files and defers a full session reload until idle |
| `tool-search` | The shared tool catalog and the `tool_search` tool, which also exposes MCP tools |

Codemode is not in this directory: it is the bundled package `@code-yeongyu/senpi-codemode`, resolved by `core/resource-loader.ts`. The global defaults `diff`, `files`, `prompt-url-widget` and `tps` live here but load through generated shims, not through `builtinExtensions`.

Shared modules that are not extensions include `rule-activation/` (`rules/` and `ttsr/`), `monitor-state-event.ts` (terminal, goal and other wake-source events) and `eval-only-routing.ts` (whether the model reaches shell tools only through `eval`).

## REGISTRATION ORDER

Order is load-bearing. Keep these constraints when inserting an entry:

- The guards (`loop-guard`, `moved-path-guard`, `kill-guard`, `credential-proxy`) come first, then `hooks`, then `permission-system`, so a refused call never runs a hook or raises a prompt.
- `imagegen` precedes `openai-image-gen`.
- `prompt-preset` precedes `chat-reply-scrub`.
- `bash-timeout` and `anthropic-bash` precede `terminal`, so its default timeout and its step-aside check see them.
- `terminal` precedes `goal`: on reload, terminal replays its monitor snapshots before goal decides whether to keep waiting.
- `cache-keepalive` precedes `handoff-hint`.
- `config-reload` follows the settings-dependent builtins.
- `tool-search` precedes `mcp`, and `mcp` stays last so its provider-payload tap observes every other builtin's changes.

## SESSION LIVENESS

`session-liveness/` is the one fold of whether the session is working (senpi#1146): turn start and settle, `herdr:blocked`, terminal monitors, wake sources and on-disk child-task records.

- It is internal (`internal: true`), so users never select it. `herdr` and `todowrite` declare `requires: ["session-liveness"]`, and `placeRequiredInternalBuiltins` in `core/resource-loader.ts` adds it whenever either is in the final set, whatever the enable and disable settings say.
- It is placed after the leading guards and policy, which keep the first veto, and ahead of everything else, so its `session_start` handler is listening before any owner publishes.
- Consumers call `connectSessionLiveness(pi.events)` from their own `session_start` and subscribe before reading. Child records are polled only while someone is subscribed.
- Each session starts from a fresh fold, so an owner of a liveness input must publish its live state again at its own `session_start` or rebind.

## ADDING A BUILTIN

1. Create `<name>/index.ts` (or `<name>.ts` for a single file) with a default export taking `pi: ExtensionAPI`.
2. Import it in `index.ts` and place it in `builtinExtensions` according to the constraints above.
3. Add a test only where the root `AGENTS.md` TEST AUTHORING GATE calls for one. Extension tests live in `packages/coding-agent/test/suite/` and use its `harness.ts`.
4. If an upstream-owned file has to change, cover it in that file's nearest `changes.md` through a change fragment.

## CONVENTIONS

- Drive session behavior through `pi.*` and the handler's `ctx`. Many builtins import shared `core/` helpers (settings, session history, compaction, logging), which is fine; reaching into `AgentSession` or duplicating what the API offers is not.
- `ExtensionContext` reaches event handlers, not the factory body. Run side effects in `pi.on("session_start", ...)`.
- Keep a single-file extension flat until there is code worth splitting.
- `external-versions.json` records the `../pi-extensions` package version each vendored builtin came from. `packages/coding-agent/scripts/sync-builtin-extensions.mjs` refreshes that metadata only: every vendored copy has diverged and is listed in `MANUAL_PACKAGES`, so port upstream behavior by hand.
- The MCP search tool is `tool_search` (`tool-search/tool.ts`). Do not reintroduce the old `mcp_search` name.

## NESTED GUIDES

`anthropic-subscription`, `compaction`, `cursor-cli-oauth`, `goal`, `gpt-apply-patch`, `loop`, `mcp`, `permission-system`, `prompt-preset`, `schedule`, `terminal` and `todotools` have their own `AGENTS.md`.
