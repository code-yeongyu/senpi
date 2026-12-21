# packages/ai

Generated: 2026-08-24. Commit `baf15a54d`.

`@earendil-works/pi-ai` is the provider-neutral streaming, model, auth, tool-call, and image API used across the monorepo. Its root surface must remain browser-safe. ESM, Node `>=24`, ordinary build with `tsgo -p tsconfig.build.json` (`src/**/*.ts` -> `dist`).

## STRUCTURE

```text
src/types.ts                    Core API/model/message contracts
src/model.ts                    Model shape; now carries upstreamModelId + serviceTier ("auto"|"flex"|"priority", backs -fast priority variants)
src/compat.ts                   Temporary legacy dispatch, registry, catalogs
src/api-registry.ts             API registration/lookup
src/model-catalog.ts            Catalog assembly over static + dynamic models
src/models-store.ts             Persisted dynamic-model store
src/api/                        Wire/API implementations and lazy wrappers
src/api/cursor-agent/           Cursor Connect-RPC client (Node-only, reached via api/cursor-agent.lazy.ts);
                                gen/agent_pb.ts is generated protobuf-es output — never hand-edit
src/cursor-agent-provider.ts    Static cursor-agent module bundle for the Bun binary override
src/cursor/                     Cursor catalog grouping, model capabilities, selection descriptors,
                                variant aliases (cursor-variant-aliases.json), store migration
proto/cursor/agent.proto        Vendored Cursor agent protocol schema (source for gen/)
src/providers/                  Provider factories, catalogs, shared transforms
src/providers/data/             COMMITTED generated per-provider model JSON (see below)
src/auth/                       Credential stores, contexts, auth helpers/types
src/node/provider-scope.ts      Node-only subpath (provider scoping); not root-reachable
src/oauth.ts                    OAuth surface re-exports
src/openai-responses-compat.ts  Responses-API compat shims
src/stream.ts                   Stream entry points
src/session-resources.ts        Per-session resource plumbing
src/context-provenance.ts       Context provenance tracking
src/legacy-api-aliases.ts       Old API-id aliases
src/compat/                     extension-oauth-types.ts
src/models.ts                   Models/provider/auth/refresh runtime (owns provider registration, auth resolution, dynamic catalog refresh, stream delegation)
src/models.generated.ts         Generated chat, image and classifier catalogs
src/image-models.ts             Image model lookup over IMAGE_MODELS in models.generated.ts
src/images.ts                   Image generation API (+ images-api-registry.ts)
src/env-api-keys.ts             Browser-safe credential detection boundary
src/wire-identity.ts            Product token/originator carried on outbound requests
src/tool-call-middleware/       Text-encoded tool protocols
src/utils/                      Key helpers: retry.ts, provider-retry.ts, retry-hint.ts, prompt-cache-ttl.ts, stop-details.ts, tool-call-id.ts, tool-schema-compat.ts
scripts/generate-models.ts      Generates provider JSON, catalog shards and models.generated.ts
test/                           Faux-first + opt-in live tests, ~53k LOC flat (own AGENTS.md; ditto test/tool-call-middleware/)
bench/                          event-stream + model-registry micro-benchmarks
```

## MODEL DATA GENERATION

- `src/providers/data/` is committed generated source: provider JSON files plus `.manifest.json` (schema in `scripts/model-data.ts`). Never hand-edit.
- `build` and `build:offline` copy committed data into `dist/providers/data` without regeneration. The offline build validates with `check:model-data` before compiling with `tsc`. Watch scripts also use `tsc`; `prepublishOnly` runs the generator before `tsc`.
- Networked regeneration is explicit: `bun run generate-models` (full) or `bun run hydrate-model-data` (`--data-only`).
- Validators: `scripts/model-data.ts` (shared schema/load) and `scripts/check-model-data.ts` (`bun run check:model-data`).

## ARCHITECTURE

- Provider factories and model catalogs live in `src/providers/`; wire protocol implementations live in `src/api/`.
- `src/api/lazy.ts` exposes `lazyApi()`. API-specific `*.lazy.ts` wrappers are the documented dynamic-import boundary.
- `src/providers/register-builtins.ts` registers compatibility behavior and currently imports only `src/compat.ts`; do not restore the old provider-loader architecture there.
- Public subpaths in `package.json`: `.`, `./compat`, `./oauth`, `./legacy-provider-ids`, wildcard `./providers/*`, `./api/*`, `./utils/*`, plus `./node/provider-scope`, `./bedrock-provider`, `./cursor-agent-provider`, `./devin-provider` (static Node-only modules), `./bun-oauth`. Keep root exports browser-safe.
- `sideEffects` is non-empty by design: `dist/compat.js`, `dist/images.js`, `dist/providers/images/register-builtins.js` register on import.
- Message transforms return new structures; never mutate shared input messages.

## WHERE TO LOOK

| Task | Path |
|---|---|
| Add or change a wire protocol | `src/api/` |
| Cursor agent transport/exec frames | `src/api/cursor-agent/`, `src/providers/cursor.ts` |
| Add provider metadata/factory | `src/providers/` |
| Translate reasoning/tool options | `src/api/simple-options.ts` |
| Cross-provider message coercion | `src/api/transform-messages.ts` |
| Add auth detection | `src/env-api-keys.ts` |
| Change auth context/storage | `src/auth/` |
| Model runtime/provider auth/refresh | `src/models.ts`, `src/auth/`, `src/providers/all.ts` |
| Change model inventory | `scripts/generate-models.ts` |
| Add text-tool protocol | `src/tool-call-middleware/` |
| Provider checklist | `README.md` provider section |

## INVARIANTS

- Dynamic imports are limited to lazy API and browser-safe credential/OAuth boundaries; ordinary source uses top-level imports.
- Generated model files are never hand-edited. Regenerate and commit intentional catalog changes. `src/api/cursor-agent/gen/agent_pb.ts` is likewise generated: run `buf generate` against `proto/cursor/agent.proto`, then `bun scripts/transform-cursor-agent-proto.mjs <in> <out>` to rewrite enums for `erasableSyntaxOnly`.
- Unit tests use `src/providers/faux.ts`; live APIs require explicit key/feature gating and must not be part of default success.
- Keep `extraBody`, tool definitions, reasoning options, usage, stop reasons, errors, and abort behavior consistent across APIs.
- Inspect installed SDK types before changing external request/response shapes.
- Preserve browser smoke coverage when changing exports or imports.

## VALIDATION

- Run the affected focused Vitest file, then `bun run test` for broad provider changes.
- Run `bun run check:browser-smoke` from the root for import/export boundary changes.
- Runtime changes require root `bun run check` and real CLI QA evidence.
- Read `src/changes.md` and the nearest child `AGENTS.md` before editing provider or middleware internals.
- Live suites are opt-in through `test/live-api-gates.ts` (`PI_ENABLE_LIVE_API_TESTS` or a per-provider `PI_ENABLE_*` flag); see `test/AGENTS.md` before adding network coverage.
