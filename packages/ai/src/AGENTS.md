# packages/ai/src

Entry-surface discipline and the API-provider scope model.

## ENTRY SURFACES

| Entry | Loads | Use for |
|---|---|---|
| `index.ts` | Side-effect-free core: types, `createModels`, auth helpers, the faux provider, utilities. No generated catalogs, real provider factories, OAuth implementations or compat. From the API registry it exports only `getApiProvider` | Browser-safe imports |
| `compat.ts` | `index` + legacy dispatch + builtin API registration + env keys + image surface + legacy aliases | Legacy/global API, registration side effects |
| `stream.ts` | Re-exports `complete`, `stream`, `streamSimple` from compat | One-line stream imports |
| `images.ts` | Image generation; resolves `model.api` through `getImagesApiProvider`, triggers image registration via side-effect import | Image generation |
| `cli.ts` | Node CLI (`#!/usr/bin/env node`) | Auth flows from the shell |
| `oauth.ts` / `bun-oauth.ts` | OAuth types and loader registration / static OAuth flows for the Bun binary | OAuth surfaces |
| `bedrock-provider.ts`, `cursor-agent-provider.ts`, `devin-provider.ts` | Static Node-only modules the Bun binary installs over the lazy wrappers | `packages/coding-agent/src/bun/runtime-modules.ts` |
| `node/provider-scope.ts` | Node-only subpath, not reachable from the root | Installing a provider scope |

## PROVIDER SCOPE (api-registry.ts)

- `ProviderScope` has `active|closed` state plus a per-scope overlay `Map`. In an active scope, lookup goes to the session overlay, then the immutable builtin set, and never to the mutable legacy global.
- A closed scope, or one another pi-ai copy shaped differently, throws on lookup and mutation; there is no silent fallback. `getApiProviderAtEvaluation` is the one exception, for builtin registration while a module evaluates.
- Builtin entries register once and retain immutable identity for active scopes; `getBuiltinApiProvider` must keep working while a scope holds unrelated overlay entries.
- The images registry (`images-api-registry.ts`) is scoped identically.
- Strict mode makes scope-less lookup throw instead of using the global registry. Strict mode and the active scope live in one realm registry (`provider-scope-registry.ts`, created only by `node/provider-scope.ts`), so every pi-ai copy in a process sees them; provider entries stay per copy (omo#12965).

## CONVENTIONS

- `Api` and `ProviderId` are open string unions, not enums. When renaming a provider id, add the old one to `legacy-provider-ids.ts` so stored state still resolves. `legacy-api-aliases.ts` holds the deprecated per-API stream function names.
- Generated provider shards use `model-catalog.ts` to flatten chat, image and classifier records. `image-models.ts` reads `IMAGE_MODELS` from the shared `models.generated.ts`. Never hand-edit generated files (see `../scripts/AGENTS.md`).
- `changes.md` is the design history for registry, catalog, OAuth, and Cursor invariants; read the relevant dated section before touching any of those.

## ANTI-PATTERNS

- Adding generated catalogs, provider factories, OAuth, or compat side effects to `index.ts`.
- Letting external image providers extend the generated `IMAGE_MODELS` catalog or builtin list instead of the images registry.
- Bypassing provider-managed request fields via `StreamOptions.extraBody`; builders reserve and protect those keys.
