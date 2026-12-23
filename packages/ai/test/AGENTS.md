# packages/ai/test

Flat Vitest suite for the whole `pi-ai` package, plus `tool-call-middleware/` (own AGENTS.md). It does not mirror `src/`: filenames encode provider and behavior (`anthropic-*`, `chatgpt-subscription-*`, `cursor-*`), and cross-cutting suites are named by concern (`stream`, `models-runtime`, `retry`, `total-tokens`, `cross-provider-handoff`).

## SHARED HELPERS

| File | Use |
|---|---|
| `live-api-gates.ts` | Live-test gates and the `PI_ENABLE_*` flag constants |
| `oauth.ts` | `resolveApiKey(provider)`; reads the real `~/.pi/agent/auth.json` and writes refreshed tokens back to it |
| `azure-utils.ts`, `bedrock-utils.ts`, `cloudflare-utils.ts` | Credential presence checks |
| `cursor-agent-exec-lifecycle-harness.ts` and `.cases.ts` | Cursor HTTP/2 and protobuf frame harness |
| `devin-agent-stream-harness.ts` | Local Devin stub server and frames |
| `anthropic-tool-reference-harness.ts` | Fake Anthropic client and request capture |
| `producer-capture-records.ts` | Capture-record assertions for the `*-producer-capture` suites |
| `json-model-generation-fixture.ts` | Runs the catalog generator in an isolated package copy |
| `model-switch-replay-fixtures.ts` | Shared history for the model-switch replay suites |
| `scratch.ts`, `codex-websocket-cached-probe.ts` | Manual live probes, not Vitest entries |

## LIVE-TEST GATING

- Never make a live provider call part of default success. Ungated network access breaks CI and offline work, and spends tokens.
- Gate every network-touching case through `live-api-gates.ts`, not raw `process.env` reads. `PI_ENABLE_LIVE_API_TESTS=1` opens every gate there; the per-provider `PI_ENABLE_*` flags open one.
- Some older suites (for example `context-overflow`, `responseid`, `cache-retention`) still gate on an API key alone, so a full run with provider keys exported makes paid calls. Unset the keys first. Do not copy that pattern.
- Check Ollama with `isOllamaLiveTestAvailable`; never assume it is installed.
- Put credential-only presence checks in the `*-utils.ts` helpers.

## CONVENTIONS

- Relative imports into source carry the explicit `.ts` extension.
- Offline tests use a fake `fetch`, local Node HTTP/HTTP2 servers, or `src/providers/faux.ts`. Assert serialized wire payloads, headers, event order, stop reasons and usage, not implementation names.
- `vitest.config.ts` aliases `@earendil-works/pi-telemetry` and `@earendil-works/pi-realm-registry` to their source, so a break in either package fails tests here.
- Isolate env mutation and temporary credential stores per suite with `beforeEach`/`afterEach`. Keep the faux-provider unregister handle and call it, so registrations do not leak across tests. Superseded providers must not publish late.
- Dated files in `fixtures/` are catalog snapshots for characterization tests; refresh them deliberately.
- Never assert on timing or sleep in stream and protocol tests; await the captured event or frame predicate. OAuth expiry tests use fake timers.
- Never let secret values reach assertions; credential tests assert metadata shape only.
- Do not mutate caller-owned tool or schema objects in normalization tests; the suite asserts that source objects survive untouched.

## COMMANDS

```bash
bun run --cwd packages/ai test                       # whole package
bun run --cwd packages/ai test test/stream.test.ts   # one file
bun run --cwd packages/ai test test/anthropic-       # provider group by prefix
```
