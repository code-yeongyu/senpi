# packages/ai/src/api

Wire protocol implementations and stream adapters. An implementation `<api>.ts` ships with a `<api>.lazy.ts` wrapper, so providers can reference it without loading its SDK.

## LAZY BOUNDARY

- Chat wrappers use `lazyApi()` from `lazy.ts`. Image wrappers expose `generateImages` and classifier wrappers (`typesafe-system-one`, `cloudflare-workers-ai-system-one`) expose `classify`. A setup failure must end the returned stream with an error event, not throw.
- Inside this directory, only `.lazy.ts` files may use `import()`. Concrete modules use top-level imports.
- `bedrock-converse-stream`, `cursor-agent` and `devin-agent` are Node-only. Their wrappers import through a variable specifier so bundlers cannot follow it, and the Bun binary installs static modules instead through `packages/coding-agent/src/bun/runtime-modules.ts`. A new Node-only API needs both halves.
- A new chat API must also be added to `BUILTIN_APIS` in `../compat.ts`, and to `KnownApi` and `ApiOptionsMap` in `../types.ts`.
- `openai-codex-responses.ts` loads in browser/Vite builds, so it cannot import `node:os` or `node:zlib` at the top level. It uses `process.getBuiltinModule` behind a runtime check. Keep that and its `NEVER convert to top-level runtime imports` comment. The same applies to any other module consumed in browser builds.

## SHARED LOGIC

Put behavior shared by several adapters in these files instead of copying it into one adapter:

- `simple-options.ts`: option translation, thinking budgets, and `applyExtraBody()`, which merges caller `extraBody` but skips the keys in each API's `*_RESERVED_BODY_KEYS` set. Never let `extraBody` overwrite the model, messages, stream, tool-call or reasoning fields. `anthropic-messages.ts` and `openai-responses.ts` have their own merge helpers over the same sets.
- `transform-messages.ts`: cross-provider message coercion. It returns new structures. Cross-model transforms drop opaque provider state that cannot round-trip. Same-model state (signed or redacted thinking, encrypted web-search state) is byte-sensitive and must be preserved exactly.
- `openai-responses-shared.ts`: shared by the OpenAI, Azure and Codex Responses adapters. It reconciles native `image_generation_call` items structurally: partial-image events are ignored, terminal output can backfill a missing done frame, and total base64 is capped before native content leaves the parser.
- `google-shared.ts`: message and tool conversion, thinking levels, thought signatures, stop reasons and retry for the Google adapters.
- `anthropic-tool-pairs.ts`: final pre-submit repair of Anthropic `tool_use`/`tool_result` pairs.
- `prompt-cache-warmers.ts`: a `.lazy.ts` wrapper registers its warmer here so `warm-prompt-cache.ts` reaches only an SDK the app already selected.

## STREAM CONTRACT

- A concrete chat module exports `stream` and `streamSimple` (`ProviderStreams` in `../types.ts`). Both must preserve usage counters, stop reasons, error events, abort behavior and partial-JSON tool-call chunks for the full response.
- In `openai-completions.ts`, do not subtract cache writes from cached tokens. Cache read and cache write are separate counters for spec-compliant providers.
- Strip unsupported native tools, thinking modes and schema keys before the request instead of letting the provider reject them.
- `bedrock-converse-stream.ts` ignores caller-supplied `authorization`, `host` and `x-amz-*` headers because SigV4 or the bearer-token path owns them. Do not forward them.
- `cloudflare-ai-binding.ts`: binding calls are pre-authenticated. Pair the sentinel `cf-aig-authorization` header with `Authorization: null` and `x-api-key: null`; otherwise the gateway treats the SDK placeholder as a provider key that overrides its stored keys.

## CURSOR AGENT

- `cursor-agent/pi-args.ts` translates arguments for both the display blocks and `packages/coding-agent/src/core/cursor-exec-bridge.ts`. Displayed and executed arguments must stay identical.
- `cursor-agent/exec-lifecycle.ts` arms one heartbeat per exec. The next timer starts only after the current write callback succeeds, so slow HTTP/2 writes cannot pile up frames.
- `cursor-conversation-rotation.ts` rotates a poisoned conversation id up to `MAX_CURSOR_CONVERSATION_ROTATIONS` times.
- `cursor-agent/reasoning-params.ts` renders the selection resolved in `../cursor/` into the protobuf request.
- `cursor-agent/gen/agent_pb.ts` is generated from `packages/ai/proto/cursor/agent.proto`. Never reuse a field number the schema marks as decoding into unknown fields.

## EXPORTS

`package.json` publishes every file here through the `./api/*` wildcard. Do not add internal-only helpers here; they become public surface.
