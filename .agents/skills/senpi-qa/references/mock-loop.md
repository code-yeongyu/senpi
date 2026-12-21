# Mock loop (Channel 3)

Run a REAL agent turn with a scripted model — deterministic, zero tokens. Two
flavors:

## A. End-to-end via the real CLI (default — `mock-loop.mjs`)

1. `scripts/lib/fake-model-server.mjs` starts a local OpenAI-compatible server.
   senpi's `openai-completions` provider uses the official `openai` SDK with
   `baseURL: model.baseUrl`, so it POSTs to `<baseUrl>/chat/completions` with
   `Authorization: Bearer <apiKey>`. The server scripts assistant turns (text
   and/or tool calls) as SSE and records every request.
2. An isolated `models.json` (written into the sandbox `SENPI_CODING_AGENT_DIR`)
   registers the server as a custom provider:

```json
{
  "providers": {
    "mock": {
      "baseUrl": "http://127.0.0.1:<port>/v1",
      "apiKey": "sk-mock-qa-7f3a",
      "api": "openai-completions",
      "models": [
        { "id": "mock-model", "baseUrl": "http://127.0.0.1:<port>/v1",
          "api": "openai-completions", "contextWindow": 128000, "maxTokens": 4096,
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 } }
      ]
    }
  }
}
```

   Schema: `ProviderConfigSchema` / `ModelDefinitionSchema` in
   `packages/coding-agent/src/core/model-registry.ts`.
3. The CLI runs `--print --provider <p> --model <m>` (or via RPC). The reply
   contains a marker only the fake server emits, and the request carries the
   mock key against localhost — so a pass proves the live binary talked to OUR
   server and never a real provider.

### baseUrl override for OpenAI and Anthropic (`--api`)

The fake server speaks all three wire formats senpi uses, selected by request
path, so `baseUrl` override is exercised for both vendors:

| `--api` | provider overridden | model `api` | request path · auth |
|---|---|---|---|
| `openai-completions` (default) | `mock` | `openai-completions` | `<baseUrl>/v1/chat/completions` · `Authorization: Bearer` |
| `anthropic-messages` | `anthropic` | `anthropic-messages` | `<baseUrl>/v1/messages` · `x-api-key` |
| `openai-responses` | `openai` | `openai-responses` | `<baseUrl>/responses` · `Authorization: Bearer` |

For `anthropic`/`openai`, the override sets `providers.<name>.baseUrl` on the
built-in provider plus a custom model, so it literally proves "point the real
anthropic/openai provider at another host." The Anthropic SDK appends
`/v1/messages` (so baseUrl is the origin, no `/v1`); the OpenAI SDKs append
`/chat/completions` or `/responses` to a `/v1` baseUrl.

The loop is **hermetic**: `mock-loop.mjs` strips provider-key env vars
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) from the sandbox so the inline
`models.json` key is the only credential — otherwise a real ambient key would
take precedence for built-in providers and reach even the localhost fake.

`--with-tool` scripts two turns (model → `bash` tool call → final text) to prove
the full loop iterates. It passes `--approve` for project trust.

### Retry and fallback scenarios

`--scenario` provisions a primary model (by default `mock/mock-model`), local fallback models,
and isolated `settings.json` retry settings. Error turns are scripted as an
exclusive turn object:

```json
{ "error": { "status": 500, "message": "overloaded_error" } }
```

The fake server returns that turn as a non-200 JSON provider error, not an SSE
stream. Each command emits `SENPI_QA_RETRY_TRANSCRIPT`, including the ordered
model request sequence, per-model attempt totals, and whether a switch occurred.

```bash
node .agents/skills/senpi-qa/scripts/mock-loop.mjs --scenario transient-recover
node .agents/skills/senpi-qa/scripts/mock-loop.mjs --scenario budget-exhaust
node .agents/skills/senpi-qa/scripts/mock-loop.mjs --scenario long-retry-after
node .agents/skills/senpi-qa/scripts/mock-loop.mjs --scenario billing-swap
```

- `transient-recover` sends two `500 overloaded_error` turns then succeeds: all
  three requests must remain on the primary.
- `budget-exhaust` sends four `500 overloaded_error` turns then succeeds: four
  primary attempts consume the retry budget before the one fallback attempt.
- `long-retry-after` sends one `429` with
  `HTTP 429: rate_limit_exceeded - retry after 3600 seconds`: the next request
  must immediately use the fallback, rather than wait an hour.
- `billing-swap` sends one `400` with the Anthropic credit-balance payload.
  The account is out of credit. The CLI must skip the first fallback on that
  provider and complete the turn on the backup provider. The default transcript
  must show one request to `mock/mock-model`, zero to `mock/mock-model-sibling`,
  and one to `mock-backup/mock-model-fallback`. Both providers use the local
  mock server. `test/suite/retry-fallback-billing-swap.test.ts` also checks
  that the session stays on the new model.

The default `--self-test` runs the standard retry scenarios end to end in addition to
its API round-trips. `--self-test --api <name>` retains the API-specific
round-trip coverage without rerunning the default retry scenarios.

`--with-reasoning` scripts a thinking block before the final text in all three
wire formats. The fake server records emitted deltas in a server-side stream log;
the command fails unless the real CLI completes, returns
`SENPI-QA-FINAL-MARKER-9d2c`, and that independent log reconstructs a reasoning
body containing `SENPI-QA-REASONING-MARKER-7f3a`. `--slow` makes the reasoning
body long, emits it in 12 chunks, and uses a 500ms inter-chunk delay so an abort
or steering driver has a deterministic in-flight window.

```bash
node .agents/skills/senpi-qa/scripts/mock-loop.mjs \
  --with-reasoning --api openai-responses
```

`--with-reasoning --serve --serve-env /tmp/senpi-qa.env` keeps that same
reasoning-scripted server alive for an external TUI. Once the sandbox, localhost
server, and `models.json` are ready, it prints `SENPI_QA_SERVE_READY=1`; the
env file is sourceable and contains the isolated agent/session paths,
`SENPI_QA_MODELS_JSON`, and explicitly blanked provider-key variables so ambient
credentials cannot leak into the TUI. It prints an auth-guard receipt before the
ready sentinel and shuts down the local server on `SIGTERM`.

`--with-text-tool-leak` and `--with-truncated-text-tool-leak` exercise Claude
XML recovery through the real source CLI for `anthropic-messages` and
`openai-completions`:

```bash
node .agents/skills/senpi-qa/scripts/mock-loop.mjs \
  --with-text-tool-leak \
  --api anthropic-messages

node .agents/skills/senpi-qa/scripts/mock-loop.mjs \
  --with-truncated-text-tool-leak \
  --api openai-completions
```

The complete mode emits the observed malformed
`antml:invoke name="bash">... </invoke></function_results>` shape as assistant
text, asserts that Bash executes exactly once, verifies both the second model
request and user-visible CLI output contain no leaked tool-protocol markup, and
completes on a scripted final turn. The truncated mode emits a started call
without `</invoke>`, uses a sentinel-writing command, and proves that the
sentinel is never created while the second request contains
`Re-issue the tool call with complete arguments.`

Each run hashes the real auth file before and after, uses only the isolated
`models.json` mock credential, removes its sandbox, and writes a sanitized
receipt under:

```text
local-ignore/qa-evidence/<date>-mock-loop-text-leak-<api>-<complete|truncated>/
```

`--self-test` includes all four API/mode combinations. Unknown commands are
classified as usage errors, write usage to stderr, and exit with status `2`.

`--with-mcp-tool <tool> --tool-args '<json object>'` uses the same two-turn
loop but requires a fixture MCP-style tool name such as `mcp_fx_tool_1`. The
script generates a sandbox extension that registers the requested
`mcp_fx_tool_<n>` as a proxy to the local MCP stdio fixture's `tool_<n>`, then
asserts both that the proxy wrote its fixture call log and that the model's
second request contains the fixture result text.

```bash
node .agents/skills/senpi-qa/scripts/mock-loop.mjs \
  --with-mcp-tool mcp_fx_tool_1 \
  --tool-args '{"value":"ok","mode":"alpha"}'
```

This proves the model can request a registered MCP fixture tool through the
live agent-loop surface. Non-`mcp_*` names and names outside the
`mcp_fx_tool_<n>` fixture family fail before the CLI run; missing registration
or a tool-not-found fallback fails because no fixture call log/result appears.
With `--evidence <slug>`, the script writes sanitized model requests and
`mcp-fixture-calls.jsonl` under `local-ignore/qa-evidence/<date>-<slug>/`.

## B. In-process faux provider (for vitest-style assertions)

For unit/integration assertions without spawning the CLI, use the faux provider
directly (`packages/ai/src/providers/faux.ts` +
`packages/coding-agent/test/suite/harness.ts`):

```ts
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
const harness = await createHarness({ api: "faux", provider: "faux", models: [{ id: "small", contextWindow: 32000 }] });
harness.setResponses([fauxAssistantMessage("Hello!")]);
await harness.session.prompt("hi");
// assert on harness events / getAssistantTexts(harness)
harness.cleanup();
```

Use flavor A to QA the real binary end to end; flavor B for fast, in-process
contract tests in the coding-agent suite.

## Why this matters

`npm test` proves unit contracts; it does not prove the agent still completes a
turn against a provider. The mock loop is that proof, at zero cost, and is the
recommended default check for any agent-loop / tool / provider change.
