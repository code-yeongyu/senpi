# packages/coding-agent/src/core/extensions

The extension system: the public API that builtin, bundled and user extensions program against. Fork features belong here as extensions whenever the API allows it. Treat `types.ts` as a published contract; a change there is breaking until proven otherwise.

## FILES

| File | Role |
|---|---|
| `types.ts` | Public API: `ExtensionAPI`, `ExtensionContext`, `ExtensionUIContext`, the `ExtensionEvent` union, `*EventResult` types, `ToolDefinition`. High merge-conflict risk on every upstream sync |
| `loader.ts` | Discovery and TypeScript import: the native Bun importer (`bun-extension-importer.ts`) under Bun, jiti on Node |
| `extension-module-cache.ts`, `extension-source-identity.ts` | The one live module generation, its compiled factories, and the check that its sources are unchanged |
| `runner.ts` | `ExtensionRunner`: dispatches events, builds contexts, and wires the `pi.*` stubs to the host through `bindCore()` |
| `wrapper.ts` | Wraps a registered tool as an `AgentTool`, gives it the runner context, and reports tools it activated as `addedToolNames` |
| `notice/` | Shared notice box and renderer adapters used by builtin renderers |
| `builtin/` | In-tree extensions; see `builtin/AGENTS.md` |
| `changes.md` | Fork tracker |

## CHOOSING AN API

Read the `ExtensionAPI` interface in `types.ts` before editing core. Its main families are tools, commands and shortcuts, flags, providers and virtual models, messages and entries, model and thinking level, session metadata, `executeTool`, MCP servers, renderers, and `on(<event>, handler)`.

- `setSessionModel` and `setSessionThinkingLevel` leave the persisted defaults untouched; `setModel` and `setThinkingLevel` do not.
- `executeTool` runs a tool through the normal validation, hook and permission pipeline. Use it instead of calling a tool's `execute` directly.
- Context arrives as the `ctx` parameter of each event handler, not on `pi`. New core data an extension needs should land as a typed `ExtensionContext` getter, not a global lookup.
- Some handlers return values the runner uses, for example `ModelSelectEventResult` from `model_select`.

## LOADING ORDER

`core/resource-loader.ts` assembles the final set in this order, which decides precedence when extensions conflict:

1. Active in-tree factories, in the `builtinExtensions` order of `builtin/index.ts`.
2. Bundled extensions (codemode), resolved from their package's `pi.extensions` entries and loaded through the same importer as user extensions.
3. Inline factories passed by an SDK or runtime caller.
4. Resolved paths: project `.senpi/extensions/`, `<agentDir>/extensions/`, settings, packages and `-e`. The global defaults (`diff`, `files`, `prompt-url-widget`, `tps`) load here through generated shims.

Internal builtins are placed after this assembly; see `builtin/AGENTS.md`.

## CONVENTIONS

- Every public API change in `types.ts` must be recorded for this directory's `changes.md`, with its expected merge conflict zones. Write it as a change fragment in `changes/unreleased/`; a PR never edits `changes.md` directly (see the root `AGENTS.md`).
- Extension factories are pure: no file reads, environment captures or other side effects at module scope or in the factory body beyond registration. Do that work in `pi.on("session_start", ...)`.
- Only the host (`core/agent-session.ts`) may call `bindCore()`. Extensions consume the bound API.
- Every `loadExtensions()` call shares one module generation while its compiled sources are unchanged (senpi#1948). A module registry cannot evict, so compiling per load would leak the whole graph per session on a multi-session host.
- The Node jiti path keeps `moduleCache: false` and is never cached, because it cannot report which files it compiled.
- Factories still run on every load, including a cache hit. Module scope is shared between sessions; extension instances are not, so per-session state must not live at module scope.

## ANTI-PATTERNS

- Adding an event without its `*EventResult` type (when handlers return a value), its `pi.on` overload and its `runner.ts` dispatch. The gap breaks extensions silently.
- Importing extension modules statically in `loader.ts`. Extensions are user-supplied, so loading must stay dynamic.
- Removing the `@mariozechner/pi-*` aliases in `loader.ts`. Installed pi-mono extensions still resolve those peer names, and without the aliases they pull a duplicate runtime from their own `node_modules`.
- Mutating `ExtensionContext` values handed to handlers. Context is read-only.
