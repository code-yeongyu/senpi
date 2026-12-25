# packages/ai/src/utils

Cross-provider behavior choke points. There is no barrel; import each module by explicit path. A change here silently reshapes every provider that shares the module, and `package.json` publishes each file through `./utils/*`.

## WHERE TO LOOK

| Task | File |
|---|---|
| A transient failure is treated as permanent, or the reverse | `retry.ts` (`classifyErrorMessage`), `retry-profile/classifiers.ts` |
| Retry backoff schedules and per-stage policy | `retry-profile/` |
| Provider returns 429 with a Retry-After we ignore | `provider-retry.ts`, `retry-hint.ts` |
| Provider error text, redaction, model-config errors | `provider-error.ts`, `secret-redaction.ts` |
| Cache TTL and the per-provider capability matrix | `prompt-cache-ttl.ts` (`getAnthropicCompat`, `getOpenAICompletionsCompat`) |
| Context overflow not detected for a provider | `overflow.ts` |
| Provider rejects a tool schema or a forced tool choice | `tool-schema-compat.ts`, `tool-choice-fallback.ts` |
| Orphaned tool results, tool-call ids | `tool-pair-repair.ts`, `tool-call-id.ts` |
| Prompt and tools read from a transcript | `transcript.ts` |
| Stream iteration and idle tracking | `event-stream.ts` (benchmark: `packages/ai/bench/event-stream.ts`) |
| Partial tool-call JSON | `json-parse.ts` |
| State shared by every bundled copy of a module | `process-singleton.ts` |

## CONVENTIONS

- Browser-safe by default: do not add a runtime top-level `node:*` import. `cursor-context-limit.ts` is the Node-only exception and must stay out of the package root graph. Modules that need an optional builtin use `process.getBuiltinModule` behind a runtime check.
- Read provider credentials and settings through `getProviderEnvValue` (`provider-env.ts`). It applies scoped overrides first and covers Bun sandboxes that expose an empty `process.env`.
- `AssistantMessageEventStream` runs `sanitizeProviderErrorMessage` on every partial, terminal event and final result. Publish provider errors through it so a raw body with credentials never reaches a consumer.
- Message classification in `retry.ts` has three outcomes. A non-retryable match wins, then a retryable match, and unmatched text is `unknown`, which is not retried on its own. Adding a pattern changes the verdict for every provider, so check the others that share the classifier.
- Encode a provider quirk as a named pattern or constant with a comment naming the provider and the observed error text. Do not add a bare regex without that wire evidence.
- Compatibility detection is layered: heuristics on provider id, base URL and model id come first, then explicit per-model `compat` values win.
- Moonshot schema normalization strips annotation keywords such as `deprecated` and `examples`; the general OpenAI-compatible path does not.
- Put a quirk that several adapters share here instead of duplicating it under `../api/`.
