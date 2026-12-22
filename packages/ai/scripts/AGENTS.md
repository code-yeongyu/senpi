# packages/ai/scripts

Run the commands below from `packages/ai`. Chat, image and classifier models share one generator. Validation uses committed data and does not fetch provider catalogs.

## FILE MAP

```text
generate-models.ts             Orchestrates full, data-only and JSON-only generation
generate-models-opengateway.ts fetchOpenGatewayModels + OpenGatewayReasoningRecorder (enrichment source)
generate-models-bai.ts, bai-models.json  B.AI catalog from committed metadata, not fetched
openrouter-catalog.ts          OpenRouter chat, image and classifier rows
models-dev-reasoning-options.ts getEffortThinkingLevelMap: models.dev effort -> thinkingLevelMap
dated-list-prices.ts, openai-priority-tier.ts, github-copilot-thinking-overrides.ts
                               Hand-maintained corrections over upstream metadata
model-data.ts                  Shared manifest/schema layer: MODEL_DATA_SCHEMA_VERSION,
                               createModelDataManifest, validateGeneratedModelData, assertExactModelIds
check-model-data.ts            Thin CLI over validateGeneratedModelData
model-shards.ts                Protects fork-owned and still-imported shards from pruning
opengateway-catalog-diff.ts    PR body and changelog fragment for the scheduled OpenGateway refresh
generate-test-image.ts         Writes test/data/red-circle.png; requires the `canvas` native dep
transform-cursor-agent-proto.mjs Rewrites protoc-gen-es enums to const objects for erasableSyntaxOnly
                               (used for both the Cursor and the Devin schema)
```

## FLAG CONTRACT (`generate-models.ts`)

| Invocation | Flags | Effect |
|---|---|---|
| `bun run generate-models` | `--strict` | Full: `src/providers/data/` JSON, `src/providers/*.models.ts` shards and `src/models.generated.ts` |
| `bun run hydrate-model-data` | `--strict --data-only` | `data/` JSON only; rejects any JSON-catalog flag |
| `bun run generate-model-catalog` | `--strict --json-only --json-output <dir>` | Publishable catalog to `.artifacts/model-catalog`; `--json-only` requires `--json-output` |
| `bun run check:model-data` | none | Validates the committed data and manifest; on failure run `bun run hydrate:model-data` from the repository root |
| `tsx scripts/generate-models.ts` | `--strict --providers <ids>` | Refreshes only the named providers; cannot be combined with `--data-only` or the JSON-catalog flags |

`--strict` turns per-provider fetch failures into a thrown error instead of a skip. Without it a network hiccup silently ships a shrunken catalog, so always keep it on for committed regeneration.

`--keep-last-good-opengateway` is the one exception for whole-catalog runs: an OpenGateway feed failure keeps the committed `data/opengateway.json` and prints a `::warning::` annotation instead of throwing. The whole-catalog workflows (`model-catalog-refresh.yml`, `publish-model-catalog.yml`, `releasability.yml`) pass it; a release never regenerates the catalog (senpi#2287), so no release entry point needs it. It requires `--strict` and is refused with `--providers`, so the daily `--strict --providers opengateway` refresh workflow stays the one job that fails on a feed break (senpi#4067).

## CONVENTIONS

- `data/` writes are staged, not in-place: a `.model-generation-*` temp dir under `src/providers/`, then rename-swap with the previous dir kept for rollback. Never write `data/` file-by-file.
- For deprecated upstream entries, `keepDeprecatedUpstream` retains only previously shipped provider/model pairs. `applyDeprecatedUpstreamMetadata` marks them deprecated.
- `model-data.ts` is the single schema authority: the manifest carries a sha256 per file plus a `structureHash`, so a hand-edit of any JSON fails `check:model-data`.
- Scripts run under `tsx` (see package scripts), use explicit `.ts` import suffixes, and import repo types from `../src/types.ts`, so they are type-checked against runtime contracts.

## ANTI-PATTERNS

- Hand-editing `src/providers/data/*.json`, generated provider shards or `src/models.generated.ts` instead of rerunning the generator. The JSON hashes do not cover TypeScript edits.
- Running generation without `--strict` and committing the diff.
- Adding a provider fetcher that does not respect the deprecation policy or the staging/rename path.
- Editing `src/api/cursor-agent/gen/agent_pb.ts` or `src/api/devin-agent/gen/cascade_pb.ts` by hand. Run `buf generate` on the schema under `proto/`, then `scripts/transform-cursor-agent-proto.mjs <in> <out>`; the exact commands are in that script's header comment.

## VALIDATION

- After any regeneration: `bun run check:model-data`, then inspect the `data/` diff for unintended model removals.
- Root-level entry points are `bun run generate:models`, `bun run hydrate:model-data`, `bun run check:model-data`; the `packages/ai` scripts are what they delegate to.
