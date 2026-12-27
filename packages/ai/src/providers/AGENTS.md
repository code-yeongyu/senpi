# packages/ai/src/providers

Provider factories, catalogs, provider metadata, and the faux test provider. Wire implementations, option translation and message transforms live in `../api/`.

## FILE MAP

```text
all.ts                   Builtin aggregation: builtinProviders, builtinModels, and getBuiltin* catalog
                         reads for chat, image and classifier models
register-builtins.ts     One line, `import "../compat.ts"`; that is the whole contract
faux.ts                  Deterministic public test provider
*.models.ts              Provider catalog shards (see ownership below)
data/                    Generated provider JSON plus .manifest.json (sha256 per file, structureHash)
images/register-builtins.ts  Image API registration; a failed lazy load returns an error AssistantImages
radius.ts, ollama.ts, devin.ts, opengateway.ts, trustedrouter.ts  Dynamic providers with refreshModels
cloudflare-auth.ts, cloudflare-stream.ts  Shared by the two Cloudflare providers
google-shared.ts, openai-responses-shared.ts  Re-exports of the ../api/ modules; edit those instead
```

## ADD OR CHANGE A PROVIDER

Follow "Adding a New Provider" in `packages/ai/README.md`. The parts that are easy to miss:

1. Add the id to `KnownProvider` in `../types.ts` and the factory to `all.ts`.
2. Build the factory with `createProvider()`, an auth helper from `../auth/helpers.ts`, and a `.lazy.ts` API wrapper, so the factory never imports an SDK.
3. Add credential detection in `../env-api-keys.ts` and model generation in `../../scripts/generate-models.ts`.
4. Set the default model in `defaultModelPerProvider` in `packages/coding-agent/src/core/model-resolver.ts`.
5. Add faux-first tests, and opt-in live coverage only where endpoint behavior must be verified.

## INVARIANTS

- Do not put wire clients back into provider factories or restore lazy registration in `register-builtins.ts`.
- Dynamic providers expose last-known models synchronously. `refreshModels` restores from `context.stored`, writes only through `context.publish`, honors `context.allowNetwork` and `context.signal`, and keeps the last good list when a fetch fails or returns nothing.
- Keep provider-specific quirks local; shared behavior belongs in clearly named shared modules.
- Do not silently drop provider-specific options.
- Keep image API registration separate under `images/`.
- Do not hardcode model inventories in runtime provider files. A dynamic provider's seed belongs in its `*.models.ts` shard.
- `data/` and generated `*.models.ts` files are never hand-edited; see `packages/ai/scripts/AGENTS.md`. Shards listed in `FORK_OWNED_MODEL_SHARDS` (`../../scripts/model-shards.ts`) are maintained by hand. Check that file before pruning, because still-imported shards are protected too.
- Run model generation only for intentional catalog changes and inspect the generated diff.
