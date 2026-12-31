## 2026-12-24 - Paused Anthropic responses continue in the same turn (senpi#9606)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: requests enable the `resumption-2026-10-08` beta where `supportsResumption` holds, unless the caller caps the output, sets `maxResumes: 0`, sends `refusalFallbacks` or suppresses betas. The event loop reads the turn through `resumeAnthropicEvents`, and usage is counted per request and added up. `server_timeout` maps to `length`. Where it holds, `strict: "prefer"` tools are sent non-strict on models that continue a cut block.

### Why

- A response that reached its output limit or the server timeout lost its rest, and `pause_turn` ended the turn.
- A request with strict tools gets no token inside a block, and a strict call that is cut arrives with no content block.

### Why an extension could not handle it

- The adapter owns the request, its retries and the stream that has to be joined.

### Expected merge conflict zones

- MEDIUM: the usage updates in the event loop of `stream`, `createRequest` and the head of `buildParams` in `anthropic-messages.ts`.

## 2026-12-29 - Unsigned tool calls leave Gemini model turns (senpi#10015)

### What changed

- `packages/ai/src/api/google-shared.ts`: a tool call Gemini 3+ cannot take back without a thought signature is written into its result's `user` turn (`Input:` and `Output:` under the `[Tool Result: ...]` line). It was a `Previously used ...` sentence in the `model` turn. Signed calls and other generations are unchanged.

### Why

- The history showed the model answering with that sentence, and after a switch from another model Gemini sometimes repeated it instead of calling the tool. #8575 had only reworded it.

### Why an extension could not handle it

- The conversion to Gemini contents runs inside the provider.

### Expected merge conflict zones

- MEDIUM: the unsigned-call branch and the text result branch of `convertMessages`.

## 2026-12-08 - Automatic 1-hour Anthropic prompt-cache TTL for turns that can outlive 5 minutes (senpi#3280)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: `turnCanOutliveShortCache` upgrades the unset prompt-cache retention fallback in `getCacheControl` (and the session-affinity `resolveCacheRetention` call in `stream`) from `"short"` to `"long"` when a turn can outlive the 5-minute default TTL: `effort` is `"high"`, `"xhigh"`, or `"max"` (with thinking not disabled), budget-based `thinkingBudgetTokens >= 16384`, or an explicit caller `maxTokens >= 16384`. `streamSimple` tags options whose `maxTokens` came solely from `buildBaseOptions`'s `model.maxTokens` ceiling so short/low/medium simple turns on 32k-128k-output Claude models keep the 5-minute default. Explicit `options.cacheRetention`, `model.cacheRetention`, and `PI_CACHE_RETENTION` (from either `ProviderEnv` or `process.env`) always win, and `"1h"` continues to be emitted only when `allowsAnthropicLongCacheRetention(model)` is true.
- `packages/ai/test/anthropic-auto-cache-ttl.test.ts`: unit coverage for adaptive reasoning effort, budget-based thinking, explicit `maxTokens >= 16384`, short turns through `stream` and `streamSimple`, explicit `cacheRetention` / `PI_CACHE_RETENTION=short` overrides, and non-first-party gateways.

### Why

- Responses with high/max reasoning or long outputs frequently take more than 5 minutes, causing the default 5-minute prompt-cache entry to expire before the next request and forcing full-cost prefix rewrites. Selecting the 1-hour tier automatically for those turns only avoids repeated cache misses without paying the 2x 1-hour cache-write cost on short turns.

### Why an extension could not handle it

- `cache_control` breakpoints and their `ttl` fields are constructed inside the `packages/ai` Anthropic Messages request builder from resolved per-request effort, thinking budget, and `maxTokens` options, including direct `@earendil-works/pi-ai` consumers that run without coding-agent extensions.

### Expected merge conflict zones

- LOW: `resolveCacheRetention`, `getCacheControl`, `streamSimple`, and `buildParams`'s `getCacheControl` call in `packages/ai/src/api/anthropic-messages.ts`.

## 2026-12-28 - A content filter stop is marked as a refusal on every route (senpi#9570)

### What changed

- `packages/ai/src/api/openai-completions.ts`, `openai-responses-shared.ts`, `google-generative-ai.ts`, `google-vertex.ts`, `bedrock-converse-stream.ts`: a stop reason that names the provider's policy sets `stopDetails: { type: "refusal" }`.
- `packages/ai/src/utils/stop-details.ts`: `policyStopDetails()` holds those stop reasons. `isClassifierRefusal()` also reads them from a recorded message, so older sessions recover.

### Why

- Only the Anthropic routes marked a refusal. On the others the turn moved to a fallback model and the refused input stayed in the conversation.

### Why an extension could not handle it

- The stop reason is mapped inside the provider adapters.

### Expected merge conflict zones

- LOW: the lines that set `rawStopReason` in each adapter.

## 2026-12-25 - Bundled providers are registered as loaders (senpi#9887)

### What changed

- `packages/ai/src/api/bedrock-converse-stream.lazy.ts`, `packages/ai/src/api/cursor-agent.lazy.ts`, `packages/ai/src/api/devin-agent.lazy.ts`: `setBedrockProviderModule()`, `setCursorAgentProviderModule()` and `setDevinAgentProviderModule()` also take a function that loads the module, run by the first use. Passing the module itself works as before.

### Why

- Registering a loaded module made every start of the compiled binary evaluate the AWS SDK and the Cursor and Devin transports.

### Why an extension could not handle it

- The provider modules load below the extension API.

### Expected merge conflict zones

- MEDIUM: `setBedrockProviderModule()`; upstream takes only the module.

## 2026-12-25 - `pi-messages` leaves out a user message's `repeatableText` (senpi#9713)

### What changed

- `packages/ai/src/api/pi-messages.ts`: `withoutRequestHints` removes `details.repeatableText` from user messages, next to `retainedAnswers`.

### Why

- A converted cell notice now carries the declaration. This adapter forwards messages as they are, and the hint is not part of the wire.

### Why an extension could not handle it

- The adapter builds the request body.

### Expected merge conflict zones

- LOW: `withoutRequestHints` in `pi-messages.ts`.

## 2026-12-27 - Claude on Bedrock drops or recovers from thinking bound elsewhere (senpi#9829)

### What changed

- `bedrock-converse-stream.ts`: requests that replay signed thinking send `block_binding` and its beta; a refusal is retried once through `ThinkingBindingRecovery`.
- `anthropic-thinking-binding.ts`: `isThinkingBindingControlRefusedText` for errors without a `status`; the beta's name moved here from `anthropic-messages.ts`.

### Why

- senpi#5587 was cured for `anthropic-messages` only.

### Why an extension could not handle it

- An extension can add the setting, but not the retry inside the provider's request.

### Expected merge conflict zones

- MEDIUM: the request loop and `buildAdditionalModelRequestFields` in `bedrock-converse-stream.ts`.

## 2026-12-26 - A failed Responses reply keeps its reported usage (senpi#7686)

### What changed

- `openai-responses-shared.ts`: `recordResponsesUsage` holds the usage and cost step of a finished response; `response.failed` uses it too.
- `openai-codex-responses.ts`: the same for Codex; `codexPricing` gives both calls one set of pricing rules.

### Why

- The backend reports what a failed reply used, and it was saved as zero.

### Why an extension could not handle it

- The event is consumed inside the provider.

### Expected merge conflict zones

- MEDIUM: `finalizeResponse` in `processResponsesStream`; LOW: `mapCodexEvents`.

## 2026-11-30 - OpenAI completions replays Google tool-call signatures

### What changed

- `packages/ai/src/api/openai-completions.ts`: capture and replay `extra_content.google.thought_signature` separately from legacy signatures and encrypted reasoning details.
- `packages/ai/src/api/transform-messages.ts`: strip the new signature outside same-model Chat Completions replay.

### Why

- `packages/ai/src/api/openai-completions.ts`: Google-backed gateways can require the exact signature field they sent when continuing after a tool result.
- `packages/ai/src/api/transform-messages.ts`: provider replay state must not carry over to another model or API.

### Why an extension could not handle it

- `packages/ai/src/api/openai-completions.ts`: the adapter owns both the incoming tool-call deltas and the outgoing tool-call serialization.
- `packages/ai/src/api/transform-messages.ts`: this shared transform owns cross-model replay isolation.

### Expected merge conflict zones

- `packages/ai/src/api/openai-completions.ts`: tool-call delta capture and same-model signature replay.
- `packages/ai/src/api/transform-messages.ts`: signature removal when normalizing tool calls.

## 2026-11-25 - Gemini MALFORMED_RESPONSE is an error stop, not an unhandled one (senpi#7437, senpi#7436)

### What changed

- `packages/ai/src/api/google-shared.ts`: `mapStopReason` returns `"error"` for the finish reason `MALFORMED_RESPONSE`, checked on the string before the `switch` over the SDK `FinishReason` enum. The Google Generative AI and Vertex adapters now report it as `Provider stopped with: MALFORMED_RESPONSE`, like `MALFORMED_FUNCTION_CALL`, instead of throwing `Unhandled stop reason: MALFORMED_RESPONSE`.

### Why

- senpi#7436. The Gemini API returns `MALFORMED_RESPONSE` for a generation that produced no content, but the `@google/genai` `FinishReason` enum does not list it (googleapis/python-genai#2937), so the exhaustive `switch` fell to its `default` branch and threw. The turn failed with an error the retry classifier does not recognise.

### Why an extension could not handle it

- The mapping runs inside the shared Google stream consumer while the stream is read; the throw happens before any extension hook sees the message.

### Expected merge conflict zones

- LOW: the first line of `mapStopReason`. Upstream's `switch` is unchanged; if the SDK enum gains `MALFORMED_RESPONSE`, the `never` check in the `switch` flags the extra line, which can then be removed.

## 2026-12-18 - Keep foreign thinking out of Claude history

### What changed

- `packages/ai/src/api/transform-messages.ts` drops foreign thinking for Claude targets before text conversion, including subscription aliases. Other routes use the last segment of the effective model ID, or the profile name when a Bedrock application profile ARN hides the model. A `claude-code` or `claude-compatible` label does not make the target Claude, nor does a namespace. `packages/ai/src/api/anthropic-messages.ts` documents the resulting replay contract.

### Why

- Turning another model's reasoning into a visible assistant reply can trigger a `reasoning_extraction` refusal after a model switch.

### Why an extension could not handle it

- Direct Messages, Bedrock and gateway requests share the AI package transform. Once converted to text, reasoning cannot be distinguished from a visible answer.

### Expected merge conflict zones

- The cross-model thinking branch in `transform-messages.ts` and the message conversion documentation in `anthropic-messages.ts`.

## 2026-10-26 - Generalize Responses tool-call ID serialization for all extension providers (senpi#4395)

### What changed

- `packages/ai/src/api/openai-responses-shared.ts`: Normalize tool call IDs for Responses-compatible providers and synthesize missing item IDs. Preserve valid same-model IDs; on model switches, omit the old ID for native OpenAI and Codex or replace it for compatible gateways. Replay native reasoning only for its originating model while retaining readable reasoning across switches.

### Why

The serializer previously gated foreign tool call ID normalization on a static set of built-in provider names. Some custom Responses-compatible gateways reject calls without an item ID. Same-provider model switches have a separate replay constraint: an original item ID may be paired with reasoning that is no longer replayed.

### Why an extension could not handle it

`packages/ai/src/api/openai-responses-shared.ts` owns wire serialization for Responses endpoints; extensions register model capabilities but cannot alter the internal transcript translation logic.

### Expected merge conflict zones

- LOW: `normalizeToolCallId` provider check and `function_call` object creation in `openai-responses-shared.ts`.

## 2026-12-25 - `pi-messages` leaves out `retainedAnswers` (senpi#9666)

### What changed

- `packages/ai/src/api/pi-messages.ts`: `withoutRequestHints` removes `retainedAnswers` next to `promptCacheBreakpoint`.

### Why

- This adapter forwards messages as they are, and the hint is not part of the wire.

### Why an extension could not handle it

- The adapter builds the request body.

### Expected merge conflict zones

- LOW: `withoutRequestHints` and its call in `pi-messages.ts`.

## 2026-12-23 - The remaining providers read a streamed tool argument once (senpi#9550)

### What changed

- `packages/ai/src/api/openai-completions.ts`, `packages/ai/src/api/mistral-conversations.ts`, `packages/ai/src/api/google-interactions.ts`, `packages/ai/src/api/pi-messages.ts`, `packages/ai/src/api/devin-agent/stream-state.ts`: each open tool call keeps a `StreamingJsonAccumulator` beside its block and appends only the new piece, as Responses, Anthropic, Bedrock and Cursor already do.
- `packages/ai/src/api/devin-agent.ts` and the four other adapters: when a call ends, and when the stream completes, fails or is aborted with a call open, its arguments come from one `parseStreamingJson` over the whole text.

### Why

- Every piece parsed all of the text so far, so the CPU cost grew with the square of the argument. A 400 KB `write` through `openai-completions` cost about 11 s of CPU and now costs about 0.3 s.
- The accumulator recovers more of a broken string than a full parse does. The closing parse keeps the arguments a tool runs with unchanged.

### Why an extension could not handle it

- The adapters parse the provider stream before any extension event exists.

### Expected merge conflict zones

- MEDIUM: the tool-call scratch state and the catch block in `openai-completions.ts`; `consumeChatStream` in `mistral-conversations.ts`, which takes the parser map as a parameter.
- LOW: `createEventConverter` in `pi-messages.ts`, `StepConverter` in `google-interactions.ts`, the Devin stream state.

## 2026-12-23 - A 503 passes on the wait in its headers (senpi#9495)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: the wait in the headers of a 503 is appended to the error text as the canonical marker, as it already was for a 429. Only a 429 also has its text searched for a wait.

### Why

- The wait of a 503 was dropped, so the retry used the default backoff.

### Why an extension could not handle it

- The adapter builds the error text.

### Expected merge conflict zones

- LOW: the `catch` block of the Anthropic stream.

## 2026-12-22 - A refused config reference is a typed cause of the failed turn (senpi#9465)

### What changed

- `packages/ai/src/api/lazy.ts`: the setup-failure message carries `errorCause: { type: "config_reference", reason }` when a config reference was refused.

### Why

- A key read through a `$file` reference was reported as ready while the engine would refuse the file; a client learned of it only from the failed turn's text.

### Why an extension could not handle it

- The message is built inside the provider stream wrapper, before any extension sees it.

### Expected merge conflict zones

- LOW: `createSetupErrorMessage` in `packages/ai/src/api/lazy.ts`.

## 2026-12-22 - Claude 5.6 thinking rule and recovery from refused strict tools (senpi#9393)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: Opus 5.6 and Sonnet 5.6 never receive `thinking: disabled`. A 400 that refuses strict tools is retried once with the `strict: "prefer"` tools sent non-strict, and the session stays non-strict. The `schema_enforcement_failed` stop reason becomes a retryable error.
- `packages/ai/src/api/bedrock-converse-stream.ts`: the same thinking rule and strict-tool retry.
- `packages/ai/src/api/constrained-sampling.ts`: add `prefersJsonSchemaStrictSampling`.
- `packages/ai/src/api/strict-tool-rejections.ts`: new; classifies the refusal and remembers it per session.

### Why

- Claude 5.6 rejects strict schemas with keywords outside JSON Schema and can stop with `schema_enforcement_failed`; both ended the turn.

### Why an extension could not handle it

- Request building and stop-reason mapping run inside the provider adapters.

### Expected merge conflict zones

- MEDIUM: `convertTools`, `createRequest` and the retry loop in `packages/ai/src/api/anthropic-messages.ts`; the send loop in `packages/ai/src/api/bedrock-converse-stream.ts`.

## 2026-12-21 - Forced tool_choice post-content stream errors carry a typed diagnostic (senpi#9386)

### What changed

- `packages/ai/src/api/openai-completions.ts`, `packages/ai/src/api/openai-responses.ts`, `packages/ai/src/api/anthropic-messages.ts`: track whether the sent request actually carried a forced `tool_choice` and wrap stream iteration with `observeStreamErrors` so provider stream errors (and explicit `finish_reason: "error"`, Responses `error`/`response.failed`, and Anthropic `event: error`, excluding premature EOFs) after non-tool output with zero tool calls stamp `forced_tool_choice_stream_error` via `recordForcedToolChoiceStreamError`.

### Why

- OpenAI-compatible gateways that cannot enforce a forced `tool_choice` (such as OpenCodex `antigravity-acp/gemini-*`) answer 200, stream text, and then end the stream with `upstream_server_error` because no tool was called. Because content had already streamed, `primeStreamUntilContent` had already completed, so the session layer had no structured signal that a forced choice was active and no tool call had been emitted.

### Why an extension could not handle it

- Whether the wire request kept a forced `tool_choice` (after `sendWithForcedToolChoiceFallback`) and whether the failure originated from the provider stream rather than a premature EOF, abort, or consumer callback are only known inside the `openai-completions` stream loop.

### Expected merge conflict zones

- LOW: the `observeStreamErrors` wrappers on the stream loops and the `recordForcedToolChoiceStreamError` calls in the `catch` blocks of `packages/ai/src/api/openai-completions.ts`, `packages/ai/src/api/openai-responses.ts`, and `packages/ai/src/api/anthropic-messages.ts`.

## 2026-12-21 - Clone providerNative web_search_call items before attaching context provenance (senpi#9385)

### What changed

- `packages/ai/src/api/openai-responses-shared.ts`: shallow-copy `providerNative` `web_search_call` `raw` objects before pushing them to `output` in `convertResponsesMessages`, and define `CONTEXT_PROVENANCE_FIELD` in `withContextProvenance` as writable and configurable (cloning non-extensible or readonly-descriptor items before defining).

### Why

- Because `<builtin:compaction>` and all other builtin `context` hooks declare `{ mutatesMessages: false }`, `dispatchContextMessages` shares the live transcript objects across passes. Pushing `block.raw` directly and calling `Object.defineProperty` without `writable: true, configurable: true` permanently stamped a readonly `__piContextProvenance` property onto the live `block.raw` on the first pass, causing the second `markOpenAiRemoteReplayBoundary` pass to crash with `TypeError: Attempting to change value of a readonly property.` (code-yeongyu/oh-my-openagent#17587).

### Why an extension could not handle it

- `convertResponsesMessages` and `withContextProvenance` live inside `@earendil-works/pi-ai` and own the Responses wire conversion called by both `<builtin:compaction>` and the Responses transport.

### Expected merge conflict zones

- LOW: `withContextProvenance` and the `providerNative` `web_search_call` branch of `convertResponsesMessages` in `packages/ai/src/api/openai-responses-shared.ts`.

## 2026-12-21 - Keep streaming parse buffers off emitted tool-call blocks (senpi#9324)

### What changed

- packages/ai/src/api/openai-completions.ts: keep `partialArgs`, `customInput` and `streamIndex` in per-stream side maps keyed by the tool-call block instead of on the block itself.
- packages/ai/src/api/mistral-conversations.ts: keep streamed argument JSON in a per-stream map keyed by tool-call key instead of a `partialArgs` field on the block.

### Why

- Every stream event carries the live assistant message, so a scratch field on a block reached whatever serialized that event, depending on when it ran relative to the provider's cleanup. Two sessions on one RPC host serialized later than one alone, so fused-equivalence E30 saw scratch fields in solo runs but not in concurrent ones.

### Why an extension could not handle it

- The fields are written and read inside the built-in provider stream state machines, before any extension or RPC consumer sees the event.

### Expected merge conflict zones

- LOW: tool-call delta accumulation in the openai-completions and mistral-conversations stream loops.

## 2026-12-21 - Preserve active OpenAI WebSocket cache entries across concurrent routing and release races (senpi#9297)

### What changed

- packages/ai/src/api/openai-codex-responses.ts: guard WebSocket cache eviction with exact entry identity and keep busy sockets alive across routing-hint changes.
- packages/ai/src/api/openai-responses.ts: guard WebSocket cache eviction with exact entry identity and register symmetric session cleanup.

### Why

- A concurrent request or stale timer could close or remove a newer live socket, interrupting an active stream or discarding the cache entry needed by the newer request.

### Why an extension could not handle it

- The race occurs inside the built-in provider WebSocket cache lifecycle before extension consumers receive stream events.

### Expected merge conflict zones

- LOW: OpenAI Responses WebSocket cache lifecycle and its focused regression tests.

## 2026-12-21 - Preserve append-only cache boundaries in provider adapters (senpi#9268)

### What changed

- `packages/ai/src/api/anthropic-messages.ts` and `packages/ai/src/api/pi-messages.ts`: preserve request-local cache-breakpoint metadata for sealed append-only summaries while stripping unsupported hints from pi wire messages.

### Why

- Provider adapters must keep the immutable summary prefix cacheable without leaking internal metadata to providers that do not support it.

### Why an extension could not handle it

- Cache breakpoint serialization is implemented at the provider adapter boundary.

### Expected merge conflict zones

- LOW: request message mapping and cache-control metadata in the Anthropic and pi adapters.

## 2026-12-21 - Stream tool-call arguments incrementally across providers (senpi#9314)

### What changed

- packages/ai/src/api/anthropic-messages.ts, packages/ai/src/api/bedrock-converse-stream.ts, and packages/ai/src/api/cursor-agent.ts: reuse the shared incremental JSON accumulator for streamed tool-call argument deltas instead of reparsing the full growing buffer.

### Why

- Long streamed tool-call arguments performed quadratic parse work and increased producer CPU and visible turn latency.

### Why an extension could not handle it

- Provider delta decoding and argument accumulation occur inside the built-in adapters before extension consumers receive tool-call events.

### Expected merge conflict zones

- LOW: streamed tool-call block creation, argument-delta handling, and terminal finalization in the three provider adapters.

## 2026-12-21 - Compose Anthropic replay repairs (senpi#9298)

### What changed

- `packages/ai/src/api/anthropic-messages.ts` checks every pre-stream rebuild for a new repair. A refused binding control is removed together with its beta while managed effort stays active.

### Why

- A gateway can reject binding controls first and a replayed thinking block second. Direct retries let the second 400 escape and strand the session.

### Why an extension could not handle it

- The provider owns the outgoing request, session replay decisions and pre-stream transport errors.

### Expected merge conflict zones

- MEDIUM: Anthropic request creation, managed effort and beta selection.

## 2026-12-21 - Bound Responses function-call prefix parsing (senpi#9147)

### What changed

- `packages/ai/src/api/openai-responses-shared.ts`: retain a per-call incremental parser for the common plain-string argument shape instead of reparsing the complete prefix on every delta, with fallback to the existing parser for unsupported syntax.

### Why

- Long streamed tool arguments performed quadratic parse work, increasing visible turn latency and producer CPU.

### Why an extension could not handle it

- Responses delta decoding occurs inside the shared provider adapter before extension consumers receive tool-call events.

### Expected merge conflict zones

- LOW: function-call slot creation and argument-delta handling.

## 2026-12-21 - Keep healthy ChatGPT WebSocket traffic alive (senpi#9277)

### What changed

- `packages/ai/src/api/openai-codex-responses.ts` and `packages/ai/src/api/websocket-liveness.ts`: report WebSocket ping/pong frames as provider transport activity.

### Why

- Long GPT-6.x reasoning turns can otherwise be cancelled by the 60-second transport-silence watchdog while the connection remains healthy.

### Why an extension could not handle it

- The provider transport owns the WebSocket liveness events and watchdog state before extension hooks run.

### Expected merge conflict zones

- LOW: ChatGPT Responses WebSocket liveness handling and transport activity callbacks.

## 2026-12-18 - openai-completions drops sampling for models that reject it (senpi#2928)

### What changed

- `packages/ai/src/api/openai-completions.ts`: `buildParams` sets `temperature` only when `compat.supportsSamplingParams`, and removes `temperature`, `top_p` and `top_k` after the `samplingParams` merge when it is false.

### Why

- A named or passthrough sampling parameter reached Claude models that answer it with a 400.

### Why an extension could not handle it

- The adapter decides which fields to send when it builds the request.

### Expected merge conflict zones

- LOW: the temperature branch and the tail of `buildParams`.

## 2026-12-13 - Respect request and model settings for empty tools (senpi#8462)

### What changed

- `packages/ai/src/api/openai-completions.ts` omits an empty tools array when either the request or the model asks for omission. Nonempty tool lists still pass through.

### Why

- Some endpoints reject empty tools after a tool call. Compaction also needs to suppress the field on models that normally keep it.

### Why an extension could not handle it

- The adapter decides which fields to send when it builds the request.

### Expected merge conflict zones

- The tool-history fallback in `buildParams`.

## 2026-12-17 - Normalize canonical tool-result image data URLs before provider serialization (senpi#1260)

### What changed

- `packages/ai/src/api/transform-messages.ts`: `transformMessages()` strips an already-present canonical `data:<mimeType>;base64,` prefix from tool-result image blocks before provider serialization, keeping `ImageContent.data` raw. Raw base64 and arbitrary or mismatched payloads pass through unchanged.
- `packages/ai/test/issue-1260-tool-result-image-data-url.test.ts` (new): deterministic coverage through `convertResponsesMessages()` pins exactly one wire `image_url` prefix for raw base64 and already-prefixed canonical tool-result images.

### Why

- senpi#1260: tool results can carry an already-prefixed data URL even though `ImageContent.data` is defined as raw base64. The Responses adapters prepend their own prefix, producing an invalid double-prefixed `image_url` that Codex rejects. Normalizing the shared boundary fixes every provider serializer at once.

### Why an extension could not handle it

- The malformed payload is inside the transcript messages that the provider adapters normalize themselves; an extension would have to rewrite conversation history before every provider call and still could not cover sessions already persisted with prefixed data.

### Expected merge conflict zones

- LOW: `transform-messages.ts`, the new `normalizeToolResultImageData()` helper and its single call in `transformMessages()` before `downgradeUnsupportedImages()`.

## 2026-12-17 - Realtime audio (#8842)
### What changed
- `packages/ai/src/api/openai-realtime.ts` negotiates an audio session and streams frames, transcripts and handoffs.
### Why
A WebSocket upgrade can succeed before the provider rejects the model.
### Why an extension could not handle it
SDK callers need the provider transport without an agent.
### Expected merge conflict zones
OpenAI authentication and audio event names.

## 2026-12-17 - Responses effort serialization (#8840)
### What changed
- `packages/ai/src/api/openai-responses.ts` and `packages/ai/src/api/openai-responses-shared.ts` map persistent to disabled.
- `packages/ai/src/api/simple-options.ts`, `packages/ai/src/api/bedrock-converse-stream.ts`, `packages/ai/src/api/google-shared.ts` and `packages/ai/src/api/azure-openai-responses.ts` preserve provider-specific limits.
### Why
Only Responses supports the new value.
### Why an extension could not handle it
Adapters build requests after extension hooks.
### Expected merge conflict zones
Budget clamps and configuration updates.

## 2026-12-17 - Hosted video and audio URLs (#8834)

### What changed

- `packages/ai/src/api/openai-responses.ts` uploads videos with a one-hour expiry and enables server-side reads. `packages/ai/src/api/openai-responses-shared.ts` serializes audio and video in user content, including attachments following function results.

### Why

- The Responses API accepts audio and video references in user messages. Neither belongs in an image block or function output.

### Why an extension could not handle it

- The transport owns the authenticated Files client and the final Responses payload.

### Expected merge conflict zones

- Message serialization, tool assembly and request preparation.

## 2026-12-17 - Media replay (#8834)
### What changed
- `packages/ai/src/api/transform-messages.ts` gates each modality. `packages/ai/src/api/anthropic-messages.ts` accepts Kimi video and legacy transcripts.
- `packages/ai/src/api/bedrock-converse-stream.ts`, `packages/ai/src/api/cursor-agent.ts`, `packages/ai/src/api/cursor-agent/measure.ts`, `packages/ai/src/api/devin-agent/request.ts`, `packages/ai/src/api/google-interactions.ts` and `packages/ai/src/api/openai-responses-shared.ts` handle the wider input union.
### Why
- Replaying unsupported media as an image produces invalid requests.
### Why an extension could not handle it
- Each adapter owns its wire blocks.
### Expected merge conflict zones
- Content conversion and history measurement.

## 2026-12-16 - Keep foreign reasoning out of Google replies (senpi#8812)

### What changed

- `packages/ai/src/api/transform-messages.ts` drops other models' thinking for Google targets.
- `packages/ai/src/api/google-shared.ts` preserves URL-safe signatures and shares level resolution with Interactions.
- `packages/ai/src/api/google-interactions.ts` clamps absent effort before selecting a wire level.

### Why

Foreign reasoning became visible reply text, and models without an off setting could miss their minimum effort.

### Why an extension could not handle it

The adapters convert reasoning to text and choose the wire level after extensions supply the transcript.

### Expected merge conflict zones

The shared thinking branch, Google signature validation and Interactions request options overlap upstream changes.

## 2026-12-15 - Accept xhigh on the Google and Vertex thinking paths (#8773)

### What changed

- `packages/ai/src/api/google-shared.ts` resolves `xhigh` and maps it to the native `XHIGH` thinking level, sent as the wire string because the pinned `@google/genai` enum stops at `HIGH`.
- `packages/ai/src/api/google-generative-ai.ts` and `packages/ai/src/api/google-vertex.ts` use the `high` token budget for `xhigh` on the `thinkingBudget` path, custom `thinkingBudgets.high` overrides included.

### Why

- The bundled Google and Vertex catalogs advertise `xhigh` for generation-4 rows, but `packages/ai/src/api/google-shared.ts` threw on it, so `packages/ai/src/api/google-generative-ai.ts` and `packages/ai/src/api/google-vertex.ts` failed before building a request (senpi#8754). This follows pi upstream's handling.

### Why an extension could not handle it

- Thinking-level resolution in `packages/ai/src/api/google-shared.ts` and budget selection in `packages/ai/src/api/google-generative-ai.ts` and `packages/ai/src/api/google-vertex.ts` run inside the adapters, before any extension hook sees the request.

### Expected merge conflict zones

- `packages/ai/src/api/google-shared.ts`: `GoogleApiThinkingLevel`, the SDK level map, `resolveGoogleThinkingLevel` and `toGoogleThinkingLevel`.
- `packages/ai/src/api/google-generative-ai.ts` and `packages/ai/src/api/google-vertex.ts`: the head of `getGoogleBudget`.

## 2026-12-15 - Format the forced-choice priming code and classify its side table (senpi#8767)

### What changed

- `packages/ai/src/api/anthropic-messages.ts` is reformatted with the repository formatter. `scripts/realm-census.json` classifies its `responsesReportingOwnActivity` WeakSet as a per-copy side table. No behavior change.

### Why

- `main` failed the Static checks format step and the realm census test after the forced-choice priming change, so every open pull request was red on those steps.

### Why an extension could not handle it

- Formatting and the census table are repository gates on the adapter source itself.

### Expected merge conflict zones

- LOW: the reformatted lines around forced-choice priming in `anthropic-messages.ts`.

## 2026-12-15 - Report rejected Google keys as authentication failures (#8753)

### What changed

- `packages/ai/src/api/google-generative-ai.ts` checks the SDK request rejection for a structured invalid-key reason and preserves the original error message.

### Why

- `packages/ai/src/api/google-generative-ai.ts` previously discarded the reason, so the client suggested resending a request with a rejected key.

### Why an extension could not handle it

- Only `packages/ai/src/api/google-generative-ai.ts` can distinguish an SDK rejection from a caller callback throwing the same error.

### Expected merge conflict zones

- `packages/ai/src/api/google-generative-ai.ts`: the initial stream request and SDK imports.

## 2026-12-15 - The completions stream loop reads reasoning fields from one ordered constant (senpi#8709)

### What changed

- `packages/ai/src/api/openai-completions.ts`: the stream loop reads the reasoning delta fields from `OPENAI_COMPLETIONS_REASONING_FIELDS`, now ordered by the loop's precedence (`reasoning_content`, `reasoning`, `reasoning_text`), instead of building an array per chunk. The constant's only other reader, `isOpenAICompletionsReasoningField`, does not depend on the order.

### Why

- The loop allocated the same three-element array for every streamed chunk; the field precedence is unchanged.

### Why an extension could not handle it

- Provider stream parsing runs inside `packages/ai` before any extension sees an event.

### Expected merge conflict zones

- LOW: the reasoning-field loop in `stream` and the field constant in `openai-completions.ts`.

## 2026-12-14 - Responses and Messages retry a forced tool_choice refused inside a 200 stream (senpi#8636)

### What changed

- `packages/ai/src/api/openai-responses.ts`: the forced-choice send primes its stream through `primeResponsesStream`; `send` is typed to the async-iterable result the turn consumes.
- `packages/ai/src/api/openai-responses-forced-choice-prime.ts` (new): `primeResponsesStream` reads up to the first event that is neither a lifecycle event (`response.created`, `response.queued`, `response.in_progress`) nor a gateway keepalive outside the `response.` namespace, and raises a pass-through `type: "error"` frame with `responsesErrorEventFailure`.
- `packages/ai/src/api/openai-responses-shared.ts`: `responsesErrorEventFailure` is extracted unchanged from the `error` branch of `processResponsesStream`, which now calls it.
- `packages/ai/src/api/anthropic-messages.ts`: `primeAnthropicResponse` parses the body with `iterateAnthropicEvents` up to the first event after `message_start`, recording the bytes it read, and returns a response that replays them before the rest of the body; the forced-choice send uses it as `prime`.
- `packages/ai/src/api/openai-completions.ts`: the inline read-ahead moves into `prime`; `createStream` is typed to the async-iterable result. Behavior unchanged.

### Why

- Gateways that answer 200 before the upstream does (a keepalive wrapper) deliver a refusal of a forced `tool_choice` in-band. Only Chat Completions read ahead far enough to retry it; Responses and Messages ended the turn as an error (`only "auto" is supported for tool_choice`).

### Why an extension could not handle it

- The refusal has to be seen before the adapter returns the response to the turn, inside the adapter's request path.

### Expected merge conflict zones

- LOW: the `sendWithForcedToolChoiceFallback` calls in `openai-responses.ts`, `anthropic-messages.ts` and `openai-completions.ts`; `primeAnthropicResponse` next to `iterateAnthropicEvents`; the `error` branch of `processResponsesStream`.

## 2026-12-14 - Stop replaying copied action headers (senpi#8669)

### What changed

- `packages/ai/src/api/transform-messages.ts` describes saved text-only calls as proposals, including when converting foreign thinking to prose. Native calls and their results keep their original pairing rules.

### Why

- Old transcripts can still teach a model to print a tool call instead of making one.

### Why an extension could not handle it

- The shared adapter converts foreign reasoning after extension hooks run.

### Expected merge conflict zones

- LOW in the assistant branch of `transformMessages`.

## 2026-12-14 - Anthropic requests stay within four cache breakpoints (senpi#8628)

### What changed

- `packages/ai/src/api/anthropic-cache-breakpoints.ts` (new): `MAX_ANTHROPIC_CACHE_BREAKPOINTS`, `countCacheBreakpoints` and `capCacheBreakpoints`. The cap keeps the system, tools and newest turn markers and drops the oldest turn markers past the limit.
- `packages/ai/src/api/anthropic-messages.ts`: `buildParams` ends with `capCacheBreakpoints`.

### Why

- The Messages API refuses a request with more than four `cache_control` blocks. The builder stayed within four only by convention; one shared guard keeps every path within it.

### Why an extension could not handle it

- The markers are placed inside the request builder, after the payload hooks that an extension can reach.

### Expected merge conflict zones

- LOW: the import block and the final `return params` of `buildParams` in `anthropic-messages.ts`.

## 2026-12-12 - Support text-only compaction requests

### What changed

- `packages/ai/src/api/openai-completions.ts` supports omitting the empty tools array for tool history and preferring disabled thinking. The existing GLM-5.3 default for normal agent turns stays unchanged.
- `packages/ai/src/api/google-shared.ts` re-exports the Gemini level detector from `packages/ai/src/utils/google-thinking-level.ts` so compaction can select the correct budget format without loading the Google SDK.

### Why

- A replayed tool result could restore an empty tools array. Omitting effort still enables thinking by default on GLM-5.3. Newer Gemini models reject numeric budgets.

### Why an extension could not handle it

- The adapters resolve the wire format, reasoning replay and token budget before the payload hook runs.

### Expected merge conflict zones

- `OpenAICompletionsOptions`, the tool history and thinking branches of `buildParams`, and the `usesGoogleThinkingLevel` export.

## 2026-12-12 - Describe unsigned history as past actions (senpi#8575)

### What changed

- `packages/ai/src/api/google-shared.ts` describes a previous invocation in past tense with a compact JSON input. It keeps the call ID, matching result, image handling and signed native path.

### Why

- The old model turn demonstrated an action header that the model could repeat verbatim after a provider switch.

### Why an extension could not handle it

- The adapter alone knows whether the first signature is usable when constructing the request.

### Expected merge conflict zones

- LOW in the unsigned branch of `convertMessages` and the signature helpers.

## 2026-12-12 - The Codex system prompt is the leading developer item, so GPT-6.2 models cache it (senpi#8569)

### What changed

- `packages/ai/src/api/openai-codex-responses.ts`: `buildRequestBody` no longer passes `includeSystemPrompt: false`, so the shared `convertResponsesMessages` emits the system prompt as the leading `developer` input item, the same way the ordinary Responses path does. Top-level `instructions` is `""` when a system prompt exists and keeps the previous default text when there is none.

### Why

- GPT-6.2-generation models append top-level `instructions` after the input, so a system prompt sent there sits behind a growing input and is never part of a cacheable prefix. Measured through senpi's real builder on the ChatGPT-subscription Codex backend: gpt-6.2-astra cached only the tools block (2816 tokens) per turn before, and about 8.8k-9.0k (the whole stable prefix) after; gpt-6.1-sol cached the prefix with either placement.

### Why an extension could not handle it

- The request body is assembled inside the provider adapter; `onPayload` could rewrite it per request, but the placement is a property of the endpoint format every caller of this adapter needs.

### Expected merge conflict zones

- LOW: the `convertResponsesMessages` options and the `instructions` field in `buildRequestBody`.

## 2026-12-11 - Codex retry sleeps remove their abort listener (senpi#8522)

### What changed

- `packages/ai/src/api/openai-codex-responses.ts`: the local `sleep` copy is deleted; the SSE retry loop waits with `utils/sleep.ts` (with `operationSignal` when the caller passed no signal), and an abort observed in the retry catch is reported as "Request was aborted" as before.

### Why

- The local copy added an abort listener per retry sleep and never removed it when the delay elapsed, so a caller signal that outlives the request collected one listener per retry (senpi#8522).

### Why an extension could not handle it

- The retry loop is internal to the provider's stream function; no extension point reaches its waits.

### Expected merge conflict zones

- LOW: the two `await sleep(...)` calls in the SSE retry loop and the import block of `openai-codex-responses.ts`.

## 2026-12-08 - SIWC cut-off answers say how to recover (senpi#8386)

### What changed

- `packages/ai/src/api/openai-responses-shared.ts`: an SIWC `response.incomplete` for `max_output_tokens` names the recovery (ask the model to continue, or raise the output limit).

### Why

- `packages/ai/src/api/openai-responses-shared.ts`: the error gave no diagnostic for a cut-off answer (senpi#5107, from #5077).

### Why an extension could not handle it

- `packages/ai/src/api/openai-responses-shared.ts` is the shared Responses stream parser that handles terminal events.

### Expected merge conflict zones

- LOW: the `response.incomplete` branch in `packages/ai/src/api/openai-responses-shared.ts`.

## 2026-11-19 - OpenAI Responses tools get an object root schema (senpi#7092)

### What changed

- `packages/ai/src/api/openai-responses-shared.ts`: `convertResponsesTools` sends function parameters through `normalizeToolParametersForObjectRoot` before strict conversion. Strict sampling is still decided on the original schema.
- `packages/ai/src/api/bedrock-converse-stream.ts`: calls the renamed `normalizeToolParametersForObjectRoot` (formerly `normalizeToolParametersForBedrock`).
- `packages/ai/src/api/devin-agent/request.ts`: calls the renamed `normalizeToolParametersForObjectRoot`.

### Why

- OpenAI rejects a function whose root schema has `oneOf`/`anyOf`/`allOf` with `invalid_function_parameters`, so every prompt on the `openai` provider failed on the `eval` tool's root union (senpi#7092).

### Why an extension could not handle it

- Tool parameters are serialized inside the provider wire builder; no extension hook rewrites the Responses tool list before it is sent.

### Expected merge conflict zones

- LOW: the `convertResponsesTools` function-tool branch in `openai-responses-shared.ts` and the tool-schema-compat import block.

## 2026-11-02 - Responses sessions recover from reasoning issued to another caller (senpi#1836)

### What changed

- `packages/ai/src/api/openai-responses.ts`: the request is stripped of reasoning items this session already saw rejected on the route, and a 400 `reasoning encrypted_content was not issued to this caller` sends the request again without the reasoning items it replayed, around the existing `allowed_tools` fallback.
- `packages/ai/src/api/openai-responses-unissued-reasoning.ts` (new): `UnissuedReasoningReplay` detects the rejection, drops whole reasoning items, and remembers their ids per session, base URL and model until session teardown.

### Why

- senpi#1836: same-model replay resent caller-bound `encrypted_content` every turn, so a session served as another caller failed every next turn with the same 400. Removing `encrypted_content` alone still fails while the item `id` remains.

### Why an extension could not handle it

- The rejection happens inside the provider request; no extension hook sees the outgoing payload again after the provider answers, so only the adapter can resend it.

### Expected merge conflict zones

- LOW: the `createRequest` / tool-limit block of `stream()` in `openai-responses.ts`.

## 2026-10-30 - Anthropic message conversion exported as `toAnthropicMessageParams` (senpi#5091)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: new exported pure `toAnthropicMessageParams(messages, model, options)` = the request path's `transformMessages` + `normalizeToolCallId` step (extracted as `transformAnthropicMessages`, which `buildParams` now calls) followed by the same `convertMessages`, with no cache breakpoints. `convertMessages` also returns `assistantSources` (param index -> the transformed assistant message it came from); `buildParams` ignores it.

### Why

- `packages/ai/src/api/anthropic-messages.ts`: the anthropic-subscription cold seed replays history as a native Claude Code transcript (senpi#1977, #3231) and must apply exactly the Anthropic rules (tool-call id normalization and pairing, signed-thinking replay, tool-result images) instead of re-deriving them.

### Why an extension could not handle it

- `packages/ai/src/api/anthropic-messages.ts`: `convertMessages` and its helpers are module-private; re-implementing them in the extension would fork the mapping.

### Expected merge conflict zones

- LOW: `buildParams`'s `transformMessages` call, the `ConvertedAnthropicMessages` interface and the two `return { messages: params, ... }` lines of `convertMessages`.

## 2026-12-05 - Google/Vertex publish the open block's index on text and thinking events (#8142)

### What changed
- `packages/ai/src/api/google-generative-ai.ts` and `packages/ai/src/api/google-vertex.ts`: `text_delta`, `text_end`, `thinking_delta` and `thinking_end` now carry `contentIndex: currentIndex` (the open block's own index) instead of `blocks.length - 1`; the `pushOpen` capture-hint wrapper is removed because the published index is now the right one.

### Why
- A provider-native part or grounding/URL-context metadata block appended while text or thinking was open made those events name the native block (senpi#4288). #4285 fixed only the internal capture through a hint; public consumers still saw the drifted index.

### Why an extension could not handle it
- The index is assigned inside the adapters' stream state machines before any event leaves the provider module.

### Expected merge conflict zones
- LOW: the open-block event sites in `packages/ai/src/api/google-generative-ai.ts` and `packages/ai/src/api/google-vertex.ts`.

## 2026-11-30 - Gemini 3/4 replay unsigned tool calls as text in every turn (senpi#6369)

### What changed

- `packages/ai/src/api/google-shared.ts`: `convertMessages` replays any assistant tool-call step that has no `thoughtSignature` as text for Gemini 3+, not only the current turn. A foreign provider's historical `functionCall` no longer reaches the request unsigned.
- The Gemini major-version match accepts vendor- and path-prefixed ids (`google-gemini-4-neon`, `models/gemini-3-pro-preview`) via `/(?:^|[^a-z0-9])gemini(?:-live)?-(\d+)/`.
- For Gemini 3+, `functionResponse` parts stay last when a user text message is merged with tool results, so a folded prompt or reminder after tool output no longer ends the request with a model turn (#3633). Gemini 2 keeps the legacy order.

### Why

Gemini 3/4 validates thought signatures on every replayed step. A session resumed on Gemini after another provider's tool calls carried an unsigned historical `functionCall` and returned `400 INVALID_ARGUMENT: Function call is missing a thought_signature in functionCall parts`. Text replay is used instead of `skip_thought_signature_validator` because Vertex rejects that sentinel (pi-mono #4032). This supersedes #4337, whose guard covered only the current turn, and absorbs #7414's prefix matching.

### Why an extension could not handle it

The message conversion and turn merging happen inside the Google provider adapter before any extension sees the request.

### Expected merge conflict zones

- MEDIUM: `convertMessages` in `google-shared.ts`, where the assistant-step replay and the user-part merge meet.
- LOW: `getGeminiMajorVersion` and its call sites.

## 2026-11-22 - Responses cache affinity honors the marked prompt prefix (senpi#5127)

### What changed

- `packages/ai/src/api/openai-prompt-cache.ts` uses the marked stable system text when deriving the cache key. Unmarked prompts keep their existing key.

### Why

- Volatile instructions after a shared prefix should reach the model without splitting otherwise identical cache keys.

### Why an extension could not handle it

- The Responses adapters derive the key after transcript normalization; the outgoing instructions and tool schemas are unchanged.

### Expected merge conflict zones

- LOW: the system-text input to the existing v1 hash in `packages/ai/src/api/openai-prompt-cache.ts`.

## 2026-11-22 - Serialize streamed reasoning details once per thinking block (senpi#3934)

### What changed

- `packages/ai/src/api/openai-completions.ts` accumulates reasoning details per thinking block and writes their merged JSON to the existing signature slot when the block finishes, including on an interrupted stream.

### Why

- `packages/ai/src/api/openai-completions.ts` previously parsed and serialized the growing signature after every detail. The final signature needs only one serialization.

### Why an extension could not handle it

- `packages/ai/src/api/openai-completions.ts` owns the provider detail loop and the normal and error finalizers; extensions see the resulting content, not the accumulation step.

### Expected merge conflict zones

- `packages/ai/src/api/openai-completions.ts`: the streaming detail accumulator, detail loop, and thinking-block finalization.

## 2026-11-22 - Summarized thinking is timed from the response start (senpi#3399, PR #7237)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: when the sent request's `thinking.display` was `"summarized"` and a non-redacted thinking block streamed, the final usage is stamped `reasoningSummarized: true`. The stamp is read from the params actually sent, so a sanitized or omitted display never earns the marker.
- `packages/ai/src/api/bedrock-converse-stream.ts`: same stamp for Anthropic-Claude models whose request carried the `"summarized"` display (the resolution extracted into `bedrockThinkingDisplay`, replacing the inline GovCloud ternary). Non-Anthropic models (raw reasoning, not a summary) and GovCloud (no display field sent) stay unstamped.

### Why

- A summarized-thinking reply bills its reasoning tokens inside `usage.output` without a `usage.reasoning` count, so the TPS notice and the persisted generation window (`packages/agent/src/response-timing.ts`, senpi#3879) started at the first summary chunk and overstated the rate (senpi#3399).

### Why an extension could not handle it

- Only the provider adapter knows the request's reasoning-display mode; the timing layer must not guess summary semantics from stream content.

### Expected merge conflict zones

- LOW: usage finalization tails of both stream adapters; the Bedrock display extraction sits on the same lines as the GovCloud display omission.

## 2026-11-22 - OpenAI-family SSE reports transport activity (senpi#4608)

### What changed

- `packages/ai/src/api/openai-completions.ts`, `packages/ai/src/api/openai-responses.ts`, and `packages/ai/src/api/azure-openai-responses.ts` report body chunks through a shared fetch wrapper before the SDK parses them.
- `packages/ai/src/api/openai-codex-responses.ts` reports body chunks from its SSE reader before decoding. WebSocket paths are unchanged.

### Why

- SSE keep-alive comments never become assistant events. Reporting the bytes lets the agent loop re-arm its existing start and idle bounds while waiting for content.

### Why an extension could not handle it

- The SDK fetch boundary and the Codex SSE reader are internal to the adapters.

### Expected merge conflict zones

- LOW: the SDK client fetch options and the Codex `parseSSE` read loop.

## 2026-11-22 - Preserve Mistral HTTP status in provider diagnostics (senpi#3251)

### What changed

- `packages/ai/src/api/mistral-conversations.ts`: attaches the response status to the HTTP error with the shared diagnostic carrier and copies it to the terminal assistant message without changing the displayed error.

### Why

- The response status distinguishes an actual 408 from a 400 whose body quotes one.

### Why an extension could not handle it

- The adapter sees the HTTP response before turning the failure into an assistant message.

### Expected merge conflict zones

- LOW: the non-OK response and stream catch in `packages/ai/src/api/mistral-conversations.ts`.

## 2026-11-04 - Kimi K3.1 Pro never receives disabled thinking (senpi#5720)

### What changed

- `packages/ai/src/api/anthropic-messages.ts` omits disabled thinking for K3.1 Pro, including gateway rows without catalog metadata. The catalog models send only `output_config.effort: low` at their floor, whether the caller requests off or the agent has already clamped it to low.

### Why

- Kimi Code answers `thinking: {type: "disabled"}` on K3.1 Pro with `400 K3.1 Pro does not support disabled thinking mode`; no `thinking` plus effort `low` is accepted (code-yeongyu/oh-my-openagent#12316).

### Why an extension could not handle it

- The thinking block is built inside the Anthropic request builder.

### Expected merge conflict zones

- LOW: the marker list.

## 2026-11-23 - sk-ant-oat API keys are sent as plain x-api-key instead of being refused (senpi#7391)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: `CLAUDE_OAUTH_TOKEN_MARKER`, `ClaudeOAuthTokenRefusedError`, `isClaudeOAuthTokenRefusedError` and `assertNotClaudeOAuthToken` are deleted, along with the assert calls in `stream()` and `streamSimple()`. An `sk-ant-oat` value given as an API key now takes the same path as any other key: the SDK client is built with `apiKey`, so the token goes out as `x-api-key` to the model's `baseUrl`.

### Why

- The refusal from senpi#5131 also blocked custom `anthropic-messages` providers whose `baseUrl` is a self-hosted Anthropic-compatible proxy that takes such a token as its key; the owner reversed the refusal part of that ruling. The Claude Code impersonation path removed by senpi#5131 (Bearer auth for oat keys, `claude-code-20250219` / `oauth-2025-04-20` betas, `claude-cli` user agent, `x-app`, the Claude Code system block, tool-name mapping) stays removed.

### Why an extension could not handle it

- The refusal ran inside the provider's `stream()` / `streamSimple()` before any request was built; no extension hook runs before it or can skip it.

### Expected merge conflict zones

- LOW: the auth assertions at the top of `stream()`'s client setup and of `streamSimple()`. Upstream still carries the OAuth stealth branch; keep every `isOAuthToken` parameter and Claude Code mapping deleted when syncing.

## 2026-11-22 - The image downgrade names a describing tool when the caller has one (senpi#7260)

### What changed

- `packages/ai/src/api/transform-messages.ts`: `downgradeUnsupportedImages` is exported and takes a third argument, `{ imageDescriptionTool?: string }` (`ImageDowngradeOptions`, also exported). With a tool name, the two placeholders that replace images for a model without image input read `(tool image omitted: this model cannot see images; call <tool> with the image's file path for a description)` and `(image omitted: this model cannot see images; <tool> describes an image given its file path)`. `transformMessages` still calls it with no options, so the six provider adapters and every caller that passes nothing produce the two existing placeholders byte for byte. The video placeholders do not change.

### Why

- senpi#7233. A text-only model that read a screenshot got only `(tool image omitted: model does not support images)`. The session offered `look_at`, which describes an image from its file path, and nothing told the model. The tool name has to come from the session, and this file must not know about session tools, so the name is a parameter. The look-at extension runs the same function before the request is built, which leaves no image for the provider's own pass to replace. Threading the name through `StreamOptions` instead would have changed every provider adapter and still missed the adapters that never call `transformMessages`.

### Why an extension could not handle it

- The session side is an extension: look-at calls this function from its `context_with_system` handler. What an extension cannot reach is the wording and the replacement rules (one placeholder for a run of images, video replaced before images), which were private to this file. A copy in the extension would be a second version to keep in step with upstream.

### Expected merge conflict zones

- LOW: the signature and first lines of `downgradeUnsupportedImages`, and the two `replaceImagesWithPlaceholder` call sites inside it. No adapter and no other export changed. If upstream restructures the image downgrade, keep an exported function that takes the tool name and re-point `packages/coding-agent/src/core/extensions/builtin/look-at/image-placeholder.ts` at it.

## 2026-11-18 - GPT-6.2 Astra and Sol are documented Ultrafast models (senpi#6948, senpi#6942)

### What changed

- `packages/ai/src/api/openai-responses-shared.ts`: `ULTRAFAST_DOCUMENTED_MODEL_IDS` gains `gpt-6.2-astra` and `gpt-6.2-sol`.

### Why

- Both 6.2 model pages document Ultrafast. Without the entry, an Ultrafast request on either model was priced at the Standard rate. OpenAI prices 6.2 API Ultrafast at 3x through 2027-02-28 and 6x after that. The shared 6x API multiplier therefore overstates the API cost until March; the subscription multiplier stays at 8x.

### Why an extension could not handle it

- Both pricing adapters read this one list. No extension hook can change the service-tier multiplier.

### Expected merge conflict zones

- LOW: the one `Set` literal.

## 2026-11-15 - shared-subscription item-limit 400s surface a typed route+remedy error (senpi#6718)

### What changed

- `packages/ai/src/api/subscription-sharing-items.ts` (new): detects the wire-evidenced ChatGPT shared-subscription item-limit error text ("User subscription sharing currently supports only...") and appends the route name and the switch-model remedy.
- `packages/ai/src/api/openai-codex-responses.ts`: a 400 whose message matches the marker is enriched at the error-classification point, naming the provider and the remedy.
- `packages/ai/src/api/openai-responses.ts`: the same enrichment in `formatOpenAIResponsesError` for the SIWC face.

### Why

- A shared ChatGPT subscription rejects requests carrying function-call items with a raw invalid_request 400, which surfaced to users as an unactionable provider error (senpi#6715). The reactive mapping names the route and the remedy at the exact failure, without refusing routes that accept the items (both subscription routes keep working per senpi#6607), and without adding any retry (a provider-level maxRetries still applies to the permanent 400).

### Why an extension could not handle it

- The mapping needs the provider identity and the raw error body inside each API client's error-classification step; extensions cannot intercept provider error handling.

### Expected merge conflict zones

- LOW: `openai-codex-responses.ts` around the SSE error assembly; `openai-responses.ts` inside `formatOpenAIResponsesError`.

## 2026-11-13 - A missing-scope 401 listing other dotted scopes first still gets guidance (senpi#6643)

### What changed

- `packages/ai/src/utils/siwc-errors.ts`: `isSiwcMissingResponsesScope` matches `api.responses.write` anywhere in the rest of the `Missing scopes:` line instead of stopping at the first dot.

### Why

- Scope names are dotted, so a 401 such as "Missing scopes: api.model.read, api.responses.write" did not match: the account was still parked as `auth_error` and the user got no guidance (senpi#6653 review).

### Why an extension could not handle it

- The pattern is read by the Responses adapter's error formatting and by the credential-pool classifier, both before any extension sees the failed turn.

### Expected merge conflict zones

- LOW: the `MISSING_RESPONSES_SCOPE` pattern in `siwc-errors.ts`.

## 2026-11-13 - A Sign in with ChatGPT 401 for a missing Responses scope says what to do (senpi#6643)

### What changed

- `packages/ai/src/api/openai-responses.ts`: `formatOpenAIResponsesError` appends `SIWC_MISSING_RESPONSES_SCOPE_GUIDANCE` (from `utils/siwc-errors.ts`) on the SIWC route when the error names the missing scope `api.responses.write`.

### Why

- The provider answers an account that is not entitled to the Responses API with a 401 and generic missing-scope prose; users read it as a sign-in failure and kept re-logging in.

### Why an extension could not handle it

- The error message is built inside the Responses adapter before any extension sees the failed turn.

### Expected merge conflict zones

- LOW: the SIWC branches of `formatOpenAIResponsesError`.

## 2026-11-13 - Sign in with ChatGPT never sends configuration_update input items (senpi#6607)

### What changed

- `packages/ai/src/api/openai-responses-shared.ts`: `convertResponsesMessages` skips `configurationUpdate` messages when the model carries `compat.siwc`, even on a catalog row flagged `supportsConfigurationUpdate`.
- `packages/ai/src/api/openai-responses.ts`: on a SIWC model flagged `supportsConfigurationUpdate`, `buildParams` takes the newest `configurationUpdate` effort in the transcript as the requested reasoning effort (`off` means no requested effort), instead of the session's cache-baseline `reasoningEffort`.

### Why

- The Sign in with ChatGPT route rejects `configuration_update` input items with 400 `subscription_sharing_unsupported_capability`, so every turn after a thinking-level change failed on gpt-6.1-sol and gpt-6-astra. Upstream pi applies the same guard (`getConfigurationUpdateEffort` returns undefined for a ChatGPT sign-in) and sends the current level as `reasoning.effort`.

### Why an extension could not handle it

- The input items and request effort are built inside the Responses adapter after every extension payload hook has run; the route is chosen per credential below the session.

### Expected merge conflict zones

- LOW: the `configurationUpdate` branch in `convertResponsesMessages` and the reasoning-effort preamble of `buildParams`.

## 2026-11-10 - One shared list of the models Ultrafast is documented for (senpi#2978)

### What changed

- `packages/ai/src/api/openai-responses-shared.ts`: new export `ULTRAFAST_DOCUMENTED_MODEL_IDS` (`gpt-6-astra`, `gpt-6.1-sol`), the single list of the models Ultrafast is documented for.
- `packages/ai/src/api/openai-responses.ts` and `packages/ai/src/api/openai-codex-responses.ts`: `getServiceTierCostMultiplier` reads the shared list instead of its own `["gpt-6-astra", "gpt-6.1-sol"]` literal. The multipliers are unchanged (6x Standard on the API, 8x of a ChatGPT plan's included usage).

### Why

- The same model set lived in three places (both adapters plus the selection warning in coding-agent), so the next Ultrafast model needed three matching edits (senpi#2978 item 2).

### Why an extension could not handle it

- Service-tier pricing is computed inside the wire adapters from the model and tier; no extension API owns the multiplier table.

### Expected merge conflict zones

- LOW: the `case "ultrafast"` line in each adapter's `getServiceTierCostMultiplier` only.

## 2026-11-09 - OpenAI Responses `long` retention sends `prompt_cache_options.ttl: "12h"` (senpi#6292, closes #6290)

### What changed

- `packages/ai/src/api/openai-responses.ts`: `getPromptCacheOptions()` sends `{ ttl: "12h" }` for `cacheRetention: "long"` on GPT-5.6+ models that accept `prompt_cache_options`, instead of `{ ttl: "30m" }`.
- `packages/ai/src/api/openai-responses-prompt-cache.ts`: `OpenAIPromptCacheOptionsPayload.ttl` accepts `"30m" | "12h"`.

### Why

- `"30m"` is OpenAI's default, so `long` bought nothing; `"12h"` is the longest documented value (write 2.5x, reads unchanged).

### Why an extension could not handle it

- The field is built inside the provider adapter and reserved from `extraBody`.

### Expected merge conflict zones

- LOW: one line in `getPromptCacheOptions()` and the payload type.

## 2026-11-07 - Codex turns are priced at the tier that was sent when the backend echoes auto/default (senpi#6156)

### What changed

- `packages/ai/src/api/openai-codex-responses.ts`: `resolveCodexServiceTier` treats a `default`, `auto` or absent response echo as uninformative and resolves to the tier that was sent; `flex`, `priority`, `fast`, `ultrafast` and `scale` echoes stay authoritative.
- `packages/ai/src/api/openai-codex-responses.ts`: the SSE path (`processStream`) now receives the sent tier from `body.service_tier` after `onPayload`, instead of the pre-hook `options.serviceTier`.
- `packages/ai/src/api/openai-codex-responses.ts`: the websocket path prices against `requestBody.service_tier` of the frame just sent.
- `packages/ai/test/chatgpt-subscription-stream.test.ts`: 6 new regression tests for senpi#2890 (auto/default echo with priority sent; explicit flex echo stays flex; `onPayload`-only priority tier on SSE and websocket).

### Why

- senpi#2890: ChatGPT-subscription Codex turns served at the Fast tier were recorded and priced as Standard (1x) when the backend echoed `auto`, and when `/fast` set the tier only through the `onPayload` payload hook. Port of the oh-my-pi v18.8.1 fixes (`204b8f3`, `6428580`).

### Why an extension could not handle it

- The service-tier resolution and the pricing fallback live inside the Codex Responses transport; an extension can only add the tier to the payload, it cannot change which tier the transport prices against.

### Expected merge conflict zones

- LOW: `resolveCodexServiceTier`, the `processStream` signature and its SSE call site, and the websocket `processResponsesStream` options.

## 2026-11-02 - Honor explicit Anthropic long-cache retention on compatible proxies (senpi#1248)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: the `getCacheControl` wire-level `cache_control.ttl` decision delegates to the shared `allowsAnthropicLongCacheRetention()` helper, so an explicit `compat.supportsLongCacheRetention` value is authoritative on any host while an unset value keeps the `api.anthropic.com` hostname inference. The file no longer imports `isAnthropicApiBaseUrl`.

### Why

- A model routed through an Anthropic-compatible proxy could explicitly declare one-hour cache support, but the wire path still required the native Anthropic hostname and silently omitted `ttl: "1h"`. Sharing one helper with the TTL resolver keeps the request TTL and the internal cache accounting from drifting.

### Why an extension could not handle it

- The cache-control object is serialized inside the private Anthropic Messages request builder before dispatch; no extension hook can rewrite that provider-wire field or keep it synchronized with the core TTL accounting.

### Expected merge conflict zones

- LOW: the prompt-cache helper import and the `ttl` expression in `getCacheControl` in `packages/ai/src/api/anthropic-messages.ts`.

## 2026-11-06 - The warm pre-flight accepts an opted-in Anthropic-compatible host (senpi#1248)

### What changed

- `packages/ai/src/api/warm-prompt-cache.ts`: the Anthropic branch returns `{ supported: false }` for a host only through the shared `supportsAnthropicCacheWarming()` predicate instead of its own `isAnthropicApiBaseUrl` check, and the model cast moved above the guard so one predicate owns both decisions.

### Why

- `warmPromptCache` refused every non-native `anthropic-messages` base URL, so an explicitly opted-in gateway got `supported: false` and the keep-alive stopped with `unsupported-model` even after the retention decision learned to honour `compat.supportsLongCacheRetention` (senpi#1248).

### Why an extension could not handle it

- The warm request is assembled inside the provider package and its SDK client is constructed there; an extension cannot rewrite the refusal or the base URL it dials.

### Expected merge conflict zones

- LOW: the Anthropic branch guard in `warmPromptCache`.

## 2026-10-30 - SIWC prewarm eligibility follows resolved cache support (senpi#5101)

### What changed

- `packages/ai/src/api/openai-responses-prompt-cache.ts`: shares the SIWC-aware explicit-cache capability resolver between prewarm eligibility and the adapter.
- `packages/ai/src/api/openai-responses.ts`: uses that resolver in `getCompat`.

### Why

- `packages/ai/src/api/openai-responses-prompt-cache.ts`: inherited explicit-cache support must not make SIWC plan usage eligible for prewarm.
- `packages/ai/src/api/openai-responses.ts`: eligibility and request construction must resolve the same capability.

### Why an extension could not handle it

- `packages/ai/src/api/openai-responses-prompt-cache.ts`: eligibility runs before adapter loading or extension request hooks.
- `packages/ai/src/api/openai-responses.ts`: the adapter owns resolved wire capabilities.

### Expected merge conflict zones

- LOW: `packages/ai/src/api/openai-responses-prompt-cache.ts` capability and eligibility helpers.
- LOW: `packages/ai/src/api/openai-responses.ts` prompt-cache imports and `getCompat`.

## 2026-10-30 - Shape public Responses requests for SIWC plan usage (senpi#5003 W8)

### What changed

- `packages/ai/src/api/openai-responses.ts`: opt-in `model.compat.siwc` selects HTTP/SSE, enforces `store: false` and `stream: true` after payload hooks, removes unsupported fields and continuation IDs, rewrites system items as developer items, and permits only local tools and web search. Flat local tools are supplied eagerly through `additional_tools`; namespaces remain intact. Non-streaming cache prewarm is rejected before sending.
- `packages/ai/src/api/openai-responses-shared.ts`: SIWC uses developer messages regardless of the model's reasoning flag and disables tool-search loading. Deferred tools use `additional_tools` when supported, otherwise they are supplied eagerly.

### Why

- `packages/ai/src/api/openai-responses.ts`: OpenAI's SIWC preview rejects these fields, hosted tools and HTTP continuation. The fork retained its request builder during the September sync instead of adopting upstream's token-prefix heuristic.
- `packages/ai/src/api/openai-responses-shared.ts`: client-executed `tool_search` is also unsupported on SIWC, so removing its declaration alone would lose deferred tool definitions.

### Why an extension could not handle it

- `packages/ai/src/api/openai-responses.ts`: transport selection and the final request after hooks are adapter internals.
- `packages/ai/src/api/openai-responses-shared.ts`: transcript conversion owns developer roles and placement of deferred tool definitions.

### Expected merge conflict zones

- `packages/ai/src/api/openai-responses.ts`: compatibility resolution, final request preparation, and cache prewarm.
- `packages/ai/src/api/openai-responses-shared.ts`: deferred mode resolution and instruction role selection.

## 2026-11-02 - openai-completions keeps proxy-returned thought signatures on replayed tool calls (senpi#4564)

### What changed

- `packages/ai/src/api/openai-completions.ts`: a streamed tool-call delta's `provider_specific_fields.thought_signature` (sent by OpenAI-compatible proxies such as LiteLLM when they serve Gemini) is kept on the tool call's `thoughtSignature`. `convertMessages()` sends it back as `provider_specific_fields: { thought_signature }` on the replayed assistant tool call (function and custom calls). A `thoughtSignature` that holds a legacy encrypted reasoning detail keeps travelling through `reasoning_details` and is not sent here. Tool-call ids are still normalized for every replay, so the c44e3d1481 protection for long or foreign ids is unchanged.

### Why

- LiteLLM returns Gemini's thought signature twice: appended to the tool-call id after `__thought__`, and in `provider_specific_fields`. On the next request it reads the field first and falls back to the id. senpi dropped the field while parsing and normalized the id (character replacement plus the 40-character cut), so the turn after every tool call answered `400 Invalid value at '...thought_signature' (TYPE_BYTES)` or `400 Invalid thought signature.` (senpi#4564, reported by bluet). Sending the field back is enough for the proxy, which prefers it over the id.
- `transformMessages()` already drops `thoughtSignature` when a tool call is replayed to a different model, so a signature only reaches the model that produced it.

### Why an extension could not handle it

- Stream parsing and the request payload are built inside the provider adapter; extensions see neither the raw tool-call deltas nor the replayed `tool_calls` entries.

### Expected merge conflict zones

- LOW: the `choice.delta.tool_calls` loop in `streamOpenAICompletions` and the `assistantMsg.tool_calls` mapping in `convertMessages()`.

## 2026-10-30 - Anthropic affinity header carries the session-affinity key (senpi#2553)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: the session-affinity header (`x-session-affinity`, or `x-session-id` for OpenRouter) carries `options.sessionAffinityKey ?? options.sessionId`; the `createClient` parameter is renamed `affinityKey`. Compat gating is unchanged.
- `packages/ai/src/api/simple-options.ts`: `buildBaseOptions` forwards `sessionAffinityKey`.

### Why

- The coding agent sends an HMAC of the session id there so a gateway never learns the session id (senpi#2553).

### Why an extension could not handle it

- The header value is computed inside the provider's client construction.

### Expected merge conflict zones

- LOW: the `cacheSessionId`/`affinityKey` line before `createClient(` in `streamAnthropic`, the `createClient` signature, and the affinity-header block in `createClient`; one added line in `buildBaseOptions`.

## 2026-10-30 - lazyStream keeps an attached provider diagnostic (senpi#3975)

### What changed

- `packages/ai/src/api/lazy.ts`: `createSetupErrorMessage` reads the diagnostic a provider adapter or credential pool attached to the error (`readProviderDiagnostic`) and keeps it on the error message as `providerDiagnostic`.

### Why

- senpi#3975: a credential pool whose every slot is limited throws its refusal through `lazyStream`. The rate-limit diagnostic it attaches, with the soonest unblock time, was dropped there, so the turn read as unclassified and the goal retried at once.

### Why an extension could not handle it

- `lazyStream` builds the error message every lazily loaded API returns; no extension sees the thrown error.

### Expected merge conflict zones

- LOW: the import block and `createSetupErrorMessage` in `lazy.ts`.

## 2026-11-03 - Replayed thinking bound to a different conversation no longer wedges a session (senpi#5587)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: `buildParams` takes a `replay` argument; a Claude request with thinking on that replays signed thinking sends `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` plus the `thinking-binding-controls-2026-08-01` beta on every thinking branch, not only the `supportsMidConvoEffort` one, unless betas are suppressed or the transport refused the control. A budget-thinking request whose final tool-use turn lost its thinking degrades thinking as a foreign turn does. `stream()` builds every attempt from the context with rejected turns stripped, rebuilds once without the binding when a transport refuses it, and on exactly the "bound to a different conversation" 400 rebuilds once on the same model without the replayed signed thinking, records an `anthropic_thinking_binding_recovery` diagnostic and a request-shape log line; a second identical refusal ends the turn with one actionable error carrying the provider diagnostic.
- `packages/ai/src/api/anthropic-thinking-binding.ts` (new): the error matchers, the Claude-only binding rule, `bindReplayedThinking`, the per-session memory of rejected turns and refused bindings (cleared at session teardown) and the unrecoverable-error builder.
- `packages/ai/src/api/anthropic-request-shape-log.ts`: `logAnthropicRecovery` writes one record per rebuilt request to the debug request-shape log.

### Why

- The binding policy was gated on a per-model compat flag set for a handful of catalog entries, so custom and gateway Claude entries, the plain adaptive and budget branches and beta-suppressed configurations replayed signed thinking with no policy. A block minted under another prefix then failed every request of the session, because the block is stored in history; nothing recognised the 400 (the unsigned-thinking matcher predates the backticked message).

### Why an extension could not handle it

- The request body, its betas and the retry around the SDK call are built inside the provider adapter; an extension's payload hook runs after `buildParams` and cannot rebuild a rejected request.

### Expected merge conflict zones

- MEDIUM: `buildParams` (the `thinkingBinding` beta shape and the budget-thinking degrade condition) and the `createRequest`/retry block in `stream()` of `anthropic-messages.ts`.
- LOW: the new module and the appended function in `anthropic-request-shape-log.ts`.

## 2026-10-30 - Preserve SIWC admission and stream failures (part of #5003)

### What changed

- `packages/ai/src/api/openai-responses.ts` preserves direct-admission detail bodies, attaches SIWC diagnostics before HTTP retries, and names unsupported parameters.
- `packages/ai/src/api/openai-responses-shared.ts` preserves structured stream error codes and parameters and requires `response.completed` on SIWC routes.

### Why

- `packages/ai/src/api/openai-responses.ts` previously lost direct-admission bodies and retried terminal account restrictions.
- `packages/ai/src/api/openai-responses-shared.ts` previously collapsed structured failures into prose and accepted incomplete SIWC responses.

### Why an extension could not handle it

- `packages/ai/src/api/openai-responses.ts` owns the SDK request and retry boundary before extension delivery.
- `packages/ai/src/api/openai-responses-shared.ts` owns the Responses event decoder before extension delivery.

### Expected merge conflict zones

- `packages/ai/src/api/openai-responses.ts`: client construction, request retries, and error formatting.
- `packages/ai/src/api/openai-responses-shared.ts`: terminal and error event branches.

## 2026-10-31 - The Claude Code OAuth impersonation request path is removed; sk-ant-oat tokens are refused (senpi#5131)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: the `isOAuthToken` branch of `createClient` is gone, and with it the Bearer auth for `sk-ant-oat` keys, the `claude-code-20250219` / `oauth-2025-04-20` identity betas, the `user-agent: claude-cli/<version>` and `x-app: cli` headers, the `claudeCodeVersion` constant, the `claude_code_version_too_old` retry (`retryWithNewerClaudeCode`, `noteTooOldClaudeCode`), the `"You are Claude Code, Anthropic's official CLI for Claude."` system block, and the Claude Code tool-name mapping (`claudeCodeTools`, `toClaudeCodeName`, `fromClaudeCodeName`) that `buildParams`, `getBetaFeatures`, `convertMessages`, `convertToolResult`, `convertTools`, `collectProviderNativeToolPairing` and the stream reader threaded through an `isOAuthToken` parameter. `createClient` returns the client. A new pre-flight `assertNotClaudeOAuthToken`, next to `assertRequestAuth` in both `stream` and `streamSimple`, throws the exported `ClaudeOAuthTokenRefusedError` (`code: "claude_oauth_token_refused"`, `provider`, `modelId`; `isClaudeOAuthTokenRefusedError` narrows it) before any client is constructed; its message names `/login anthropic-subscription`, `CLAUDE_CODE_OAUTH_TOKEN` and `anthropic-subscription/<model>`. The system block holds a cache checkpoint only when a system prompt exists.

### Why

- senpi#5131, owner ruling 2026-10-31: senpi must not send a Claude subscription token to the Messages API while presenting itself as Claude Code. #3315 moved subscriptions to the Agent SDK lane and #4515 deleted the PKCE login, but a token placed in `ANTHROPIC_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, an `anthropic` API-key credential or a `models.json` `apiKey` still took this path. The refusal replaces a silent `401` from the API with the action the user needs.

### Why an extension could not handle it

- The client construction, headers and request body of the builtin `anthropic-messages` API are pi-ai's own; an extension cannot remove a header branch from them.

### Expected merge conflict zones

- HIGH: upstream still carries the OAuth stealth branch (`createClient`, `buildParams`, `convertMessages`, `convertTools`). Keep every `isOAuthToken` parameter and Claude Code mapping deleted; keep `assertNotClaudeOAuthToken` beside `assertRequestAuth`.

## 2026-10-30 - Request-level strict tool sampling (senpi#4821)

### What changed

- `packages/ai/src/api/openai-completions.ts`: `convertTools` resolves function-tool strictness before serialization. With `mixedStrictTools: false`, a non-strict function tool downgrades every function tool; a required-strict tool instead fails before sending and names both conflicting tools. Grammar tools are excluded.

### Why

- `packages/ai/src/api/openai-completions.ts`: OpenGateway rejects requests mixing strict and non-strict function tools. Per-tool schema fallback left strict siblings enabled.

### Why an extension could not handle it

- `packages/ai/src/api/openai-completions.ts`: the adapter owns strict-schema conversion and the final wire tool definitions.

### Expected merge conflict zones

- LOW: `packages/ai/src/api/openai-completions.ts` `convertTools`.

## 2026-10-27 - Anthropic sends the cross-session stable system prefix as its own cached block (senpi#4447)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: `buildParams` builds `params.system` through `anthropicSystemTextBlocks`, passing the leading system message's `stablePrefix`.
- `packages/ai/src/api/anthropic-system-blocks.ts`: new. When the rendered prompt still starts with the recorded stable prefix it goes out as two text blocks whose concatenation is the prompt; the stable block carries the system `cache_control`, the tail none, so the breakpoint count is unchanged. A prompt that no longer starts with it (a later `context_with_system` rewrite) goes out as one block.

### Why

- One system block with one breakpoint missed whenever any byte of a volatile tail (memory, MCP instructions) differed between sessions, so a new session read only the tools prefix and re-wrote the ~20k-token stable prompt.

### Why an extension could not handle it

- System block construction and breakpoint placement happen inside `packages/ai/src/api/anthropic-messages.ts` after every extension hook.

### Expected merge conflict zones

- LOW: the `params.system` assignment in `buildParams` in `packages/ai/src/api/anthropic-messages.ts`.

## 2026-10-30 - Anthropic SSE reports transport activity (senpi#4608)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: `iterateSseMessages` calls an `onBytes` callback for every non-empty body chunk, before parsing, so `ping` events and `:` comments count; `iterateAnthropicEvents` and the stream pass `options.onTransportActivity` into it.
- `packages/ai/src/api/simple-options.ts`: `buildBaseOptions` forwards `onTransportActivity`.

### Why

- Keep-alives are dropped by the SSE parser (comments) or the event filter (`ping`), so the agent loop could not see that an accepted request was still alive while the model thought before its first token.

### Why an extension could not handle it

- The SSE reader is internal to the adapter.

### Expected merge conflict zones

- LOW: `iterateSseMessages` read loop and signature; `iterateAnthropicEvents` call site; `buildBaseOptions` field list.

## 2026-10-26 - The remaining provider families capture block seeds at emission (senpi#4285, part of #4272)

### What changed

- `packages/ai/src/api/bedrock-converse-stream.ts`: the stream is created with capture. Each `signature` reasoning
  delta, which grows `thinkingSignature` with no event, records a `message_block_metadata` `thinkingSignatureDelta`;
  the first `redactedContent` of a block records `redacted: true` (plus `thinkingSignature: ""` when a signature had
  accumulated) before the placeholder `thinking_delta`.
- `packages/ai/src/api/mistral-conversations.ts`, `packages/ai/src/api/pi-messages.ts`: the stream is created with
  capture. Their tool argument text grows by exactly the emitted deltas and is parsed on every delta (Pi keeps it in
  the converter's closure-local `toolJson` store), so the default capture already records the raw spelling and the
  parse frontier; Mistral's object arguments are recorded in the spelling the adapter emitted.
- `packages/ai/src/api/google-generative-ai.ts`, `packages/ai/src/api/google-vertex.ts`: the stream is created with
  capture. A thought signature that `retainThoughtSignature` installs on a text or thinking block records a
  replacement `textSignature`/`thinkingSignature`; the tool delta (`JSON.stringify` of complete arguments) carries
  `parsedThrough: 0`, so the complete parsed seed stays authoritative; native parts and the candidate's
  `groundingMetadata`/`urlContextMetadata` blocks, appended with no event, record `message_block_state` insert and end
  sharing one frozen copy.
- `packages/ai/src/api/cursor-agent.ts` (fork-only): the stream is created with capture; an MCP argument delta
  carries the parse frontier at Cursor's throttled reparse (`kStreamingLastParseLen`), so the stale preview survives
  until the next 1024-unit reparse.
- `packages/ai/src/api/devin-agent.ts`, `packages/ai/src/api/devin-agent/stream-state.ts` (fork-only): the stream is
  created with capture; a replaced `thinkingSignature` and a tool name that arrives after its start record
  `message_block_metadata`.

### Why

- These adapters mutate public blocks with no event (Bedrock signature growth and redaction, Google signatures and
  native/grounding blocks, Devin signatures and late names) or hold raw argument text in adapter state; only the
  adapter knows those facts at emission time (R3.C6.2, ruling 05 D1-D3). S02a-1 covered Anthropic, Responses and
  Completions; this completes the producer side.

### Why an extension could not handle it

- The mutations happen inside adapter closures before any event exists; no hook exposes the emitted spelling, the
  parse frontier or the event-less native blocks.

### Expected merge conflict zones

- LOW: each adapter's stream construction line.
- LOW: `bedrock-converse-stream.ts` `handleContentBlockDelta` signature and redaction branches.
- LOW: `google-generative-ai.ts`/`google-vertex.ts` text/thinking delta branches, the `functionCall` delta push, the
  native-part branch and the grounding/urlContext metadata branches.

## 2026-10-25 - Anthropic, Responses and Completions capture seeds and native transitions at emission (senpi#4277, part of #4272)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: the stream is created with capture. Unknown (native) blocks record a
  `message_block_state` insert at `content_block_start` and an end at `content_block_stop` after `raw.input` is
  parsed; each `signature_delta` records only its delta as `thinkingSignatureDelta`.
- `packages/ai/src/api/openai-responses-shared.ts`: `processResponsesStream` enables capture on its stream; a
  `function_call` start carries its possibly nonempty raw prefix (`item.arguments`) while its parsed seed stays
  `{}`; native items record insert and replacement end in original index order, including image reconciliation
  and terminal backfill; an `arguments.done` that does not extend the streamed prefix records an authoritative
  `message_tool_arguments_reset`.
- `packages/ai/src/api/openai-responses.ts`, `packages/ai/src/api/openai-codex-responses.ts`,
  `packages/ai/src/api/azure-openai-responses.ts`: the stream is created with capture, so `start` is captured too.
- `packages/ai/src/api/openai-completions.ts`: the stream is created with capture. Deferred mixed-event flushes
  emit starts whose coverage matches what they already hold: replayed deltas start at offset 0, and a tool start's
  raw prefix is the deferred normalized deltas (function or grammar spelling) with its parse frontier at their end.
  Per-chunk `reasoning_details` signature growth is not recorded (each chunk re-serializes the whole list); the
  `thinking_end` block and the terminal message carry the final signature.
- `packages/ai/src/api/lazy.ts`: the lazy wrapper is carrier-aware. Its forwarder reads the inner stream with
  `assistantEvents`, so events keep their carriers and progress records cross to the outer stream as they are read
  without an extra forwarder turn; the outer stream registers a records reader that keeps its cancellation.

### Why

- These adapters mutate public blocks without an event (native insert/end, signature growth, raw replacement) and
  hold raw argument spelling in adapter state; only the adapter knows them at emission time (R3.C6.2, ruling 05
  D1-D3). Builtin providers load through `lazyApi`, so the lazy wrapper must carry what the adapter captured.

### Why an extension could not handle it

- The mutations happen inside adapter closures before any event exists; no hook exposes the emitted raw spelling,
  coverage or native transitions.

### Expected merge conflict zones

- LOW: each adapter's stream construction line.
- LOW: `anthropic-messages.ts` `content_block_start` native branch, `signature_delta` branch and the
  `content_block_stop` `providerNative` branch.
- MEDIUM: `openai-responses-shared.ts` `createSlot` (function call and native slots), the image backfill loop,
  the `arguments.done` branch and the native `output_item.done` branches.
- LOW: `openai-completions.ts` `flushDeferredBlocks`.
- LOW: `lazy.ts` `setCancellationHandler` and the source iterator in `lazyStream`.

## 2026-10-22 - Anthropic stable-prefix cache checkpoints (senpi#3242)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: `convertMessages` puts `cache_control` on the last `text`/`tool_use` block of an assistant message carrying `promptCacheBreakpoint` (never on a thinking block). Two hints are honoured when the system block holds a checkpoint (OAuth identity or a system prompt), and the second takes the tools checkpoint's slot because the system checkpoint covers the tools before it. Otherwise only the oldest hint is honoured. A hinted request drops the preceding tool-loop checkpoint, so a request never exceeds four breakpoints; a turn with ten or more parallel tool calls can then push the previous entry past the 20-block lookback and re-write the tail since the cut (bounded by the 10% block budget).
- `packages/ai/src/api/pi-messages.ts`: strips `promptCacheBreakpoint` from assistant messages before sending, because the pi-messages wire carries `context.messages` as they are.

### Why

- `packages/ai/src/api/anthropic-messages.ts`: Anthropic finds earlier cache entries only within about 20 blocks before a breakpoint, and the breakpoints sat at the end of the conversation. A context-reduction step's request therefore read only the system prefix and re-wrote everything after it (400K-780K tokens per step on 1M windows in the reports). A checkpoint at the last message the frontier leaves unchanged lets the next step read that prefix.
- `packages/ai/src/api/pi-messages.ts`: the pi-messages wire carries `context.messages` as they are, so a request-local hint must not leak onto it.

### Why an extension could not handle it

- `packages/ai/src/api/anthropic-messages.ts`: breakpoint placement is the adapter's own request construction, after every extension payload hook.
- `packages/ai/src/api/pi-messages.ts`: the adapter serializes the message list itself.

### Expected merge conflict zones

- `packages/ai/src/api/anthropic-messages.ts`: `buildParams` (marker count, `toolCacheControl`, the `convertMessages` call), `convertMessages` (assistant branch, final checkpoint block) and the new `markAssistantMessageCacheCheckpoint`.
- `packages/ai/src/api/pi-messages.ts`: the `context.messages` mapping in the request payload.

## 2026-10-21 - usage.reasoning is left unset when the provider reports no reasoning count (senpi#3879)

### What changed

- `packages/ai/src/api/openai-completions.ts`: `usage.reasoning` is set only when `completion_tokens_details.reasoning_tokens` is a finite number (through `utils/reported-count.ts` `reportedCount`); absent, `null` or non-finite leaves it unset, and a reported 0 stays 0. It used to be `|| 0`.
- `packages/ai/src/api/openai-responses-shared.ts`: `usage.reasoning` is set only when `output_tokens_details.reasoning_tokens` is a finite number (through `utils/reported-count.ts` `reportedCount`); absent, `null` or non-finite leaves it unset, and a reported 0 stays 0. It used to be `|| 0`.
- `packages/ai/src/api/google-generative-ai.ts`: `usage.reasoning` is set only when `usageMetadata.thoughtsTokenCount` is a finite number (through `utils/reported-count.ts` `reportedCount`); absent, `null` or non-finite leaves it unset, and a reported 0 stays 0. It used to be `|| 0`.
- `packages/ai/src/api/google-vertex.ts`: `usage.reasoning` is set only when `usageMetadata.thoughtsTokenCount` is a finite number (through `utils/reported-count.ts` `reportedCount`); absent, `null` or non-finite leaves it unset, and a reported 0 stays 0. It used to be `|| 0`.

### Why

- `packages/ai/src/api/openai-completions.ts`: `Usage.reasoning` is documented as "left undefined by providers that don't" expose a breakdown, but these adapters zero-filled it, so a client could not tell a reported zero from no data and showed "Reasoning 0" for providers that never report it (desktop #3729 review).
- `packages/ai/src/api/openai-responses-shared.ts`: `Usage.reasoning` is documented as "left undefined by providers that don't" expose a breakdown, but these adapters zero-filled it, so a client could not tell a reported zero from no data and showed "Reasoning 0" for providers that never report it (desktop #3729 review).
- `packages/ai/src/api/google-generative-ai.ts`: `Usage.reasoning` is documented as "left undefined by providers that don't" expose a breakdown, but these adapters zero-filled it, so a client could not tell a reported zero from no data and showed "Reasoning 0" for providers that never report it (desktop #3729 review).
- `packages/ai/src/api/google-vertex.ts`: `Usage.reasoning` is documented as "left undefined by providers that don't" expose a breakdown, but these adapters zero-filled it, so a client could not tell a reported zero from no data and showed "Reasoning 0" for providers that never report it (desktop #3729 review).

### Why an extension could not handle it

- `packages/ai/src/api/openai-completions.ts`: usage parsing happens inside the adapter's stream before any extension sees the message.
- `packages/ai/src/api/openai-responses-shared.ts`: usage parsing happens inside the adapter's stream before any extension sees the message.
- `packages/ai/src/api/google-generative-ai.ts`: usage parsing happens inside the adapter's stream before any extension sees the message.
- `packages/ai/src/api/google-vertex.ts`: usage parsing happens inside the adapter's stream before any extension sees the message.

### Expected merge conflict zones

- LOW: `packages/ai/src/api/openai-completions.ts`, the `reasoning` line of the usage object.
- LOW: `packages/ai/src/api/openai-responses-shared.ts`, the `reasoning` line of the usage object.
- LOW: `packages/ai/src/api/google-generative-ai.ts`, the `reasoning` line of the usage object.
- LOW: `packages/ai/src/api/google-vertex.ts`, the `reasoning` line of the usage object.

## 2026-10-22 - Replace Biome with oxlint and oxfmt (senpi#3976)

### What changed

- `packages/ai/src/api/google-shared.ts`: the empty `providerNative` branch gains a comment saying those blocks are not replayed to Google (oxlint `no-lone-blocks`).
- `packages/ai/src/api/openai-completions.ts`: an `oxlint-disable-next-line eslint/no-unassigned-vars` comment on `streamedReasoningDetails`, citing senpi#3934, which tracks the lost serialize-once.

### Why

- The repository moved lint and format from Biome to oxlint 1.89.0 and oxfmt 0.74.0 (senpi#3976). oxlint reports this site where Biome did not; the change keeps behaviour identical.

### Why an extension could not handle it

- Lint configuration and source comments are read by the linter before any agent code runs.

### Expected merge conflict zones

- The `providerNative` branch of the Google message conversion and the reasoning-details declaration in `openai-completions.ts`. senpi#3934 removes the disable comment when it restores the assignment.

## 2026-10-21 - Responses cache affinity follows the stable prefix (omo#10775)

### What changed

- `packages/ai/src/api/openai-prompt-cache.ts`: derives a bounded, versioned key from model id, leading instructions, and the sorted tool schema set, excluding session ids and conversation messages.
- `packages/ai/src/api/openai-responses.ts`, `packages/ai/src/api/openai-codex-responses.ts`, and `packages/ai/src/api/azure-openai-responses.ts`: use that derivation whenever caching is enabled, including native GPT-5.6+ requests and prewarm. Subscription transport headers and WebSocket ownership remain session-scoped.
- `packages/ai/src/api/openai-responses-shared.ts`: emits Responses tools in name order without mutating the caller's array.

### Why

- `packages/ai/src/api/openai-prompt-cache.ts`: session UUID keys prevent new sessions and task children with identical prefixes from sharing cache affinity.
- `packages/ai/src/api/openai-responses.ts`, `packages/ai/src/api/openai-codex-responses.ts`, and `packages/ai/src/api/azure-openai-responses.ts`: all Responses transports need the same prefix-derived body key so API-key, subscription, Azure, prewarm, and compaction calls agree.
- `packages/ai/src/api/openai-responses-shared.ts`: stable tool ordering is required for identical provider-prefix bytes.

### Why an extension could not handle it

- `packages/ai/src/api/openai-prompt-cache.ts`: the derivation is shared provider behavior, not a session extension concern.
- `packages/ai/src/api/openai-responses.ts`, `packages/ai/src/api/openai-codex-responses.ts`, and `packages/ai/src/api/azure-openai-responses.ts`: these adapters construct cache fields before extension payload hooks and are shared by every session.
- `packages/ai/src/api/openai-responses-shared.ts`: the adapter serializes tool schemas after extension tool registration, so an extension cannot enforce transport-wide ordering.

### Expected merge conflict zones

- `packages/ai/src/api/openai-prompt-cache.ts`: shared derivation and clamp.
- `packages/ai/src/api/openai-responses.ts`, `packages/ai/src/api/openai-codex-responses.ts`, and `packages/ai/src/api/azure-openai-responses.ts`: imports and request builders.
- `packages/ai/src/api/openai-responses-shared.ts`: `convertResponsesTools`.

## 2026-10-20 - chatgpt-subscription failures carry a classified providerDiagnostic (senpi#3771)

### What changed

- `packages/ai/src/api/openai-codex-responses.ts`: the HTTP refusal, the in-stream `error` event and the `response.failed` event attach a diagnostic from `codexHttpProviderDiagnostic` / `codexEventProviderDiagnostic` to the error they throw, and the outer `catch` copies `readProviderDiagnostic(error) ?? transportProviderDiagnosticFromError(error)` onto `output.providerDiagnostic` for `stopReason: "error"`. `response.failed` uses `describeChatGptUsageLimitEvent` on its nested `response.error` like the `error` branch does.
- `packages/ai/src/api/openai-codex-responses/provider-diagnostic.ts` (fork-only): reads `error.code`/`error.type`, the inline or HTTP status, and `resets_at`/`resets_in_seconds`. A recognized code classifies (`usage_limit_reached`, `usage_not_included` -> `quota`; `rate_limit_exceeded` -> `rate_limit`) with `resetsAt`; otherwise a classifying status, then a safe lowercase error type (or the event type) as the code of an `unknown` diagnostic.

### Why

The adapter never minted a diagnostic, so every ChatGPT-subscription failure, a usage limit included, read "could not be classified (chatgpt-subscription, no code)".

### Why an extension could not handle it

The diagnostic rides the provider's thrown error inside the adapter, before any extension sees the failure.

### Expected merge conflict zones

- LOW: the HTTP `throw` in the retry loop, the outer `catch` of `stream()`, and the `error` / `response.failed` branches of `mapCodexEvents` in `openai-codex-responses.ts`.

## 2026-10-19 - ChatGPT subscription Fast and Ultrafast costs use the included-usage rates (oh-my-openagent#10540)

### What changed

- `packages/ai/src/api/openai-codex-responses.ts`: `getServiceTierCostMultiplier` returns 2.5 for `priority`/`fast` on every model (was 2, or 2.5 for `gpt-5.5` only) and 8 for GPT-6 Astra / GPT-6.1 Sol `ultrafast` (was 6). The `openai-responses.ts` adapter keeps the API rates (2x, 6x).

### Why

- This adapter serves only the ChatGPT subscription lane, which spends the plan's included usage. [OpenAI's Codex pricing page](https://developers.openai.com/codex/pricing) meters Fast at 2.5x Standard and Ultrafast at 8x against included usage; 2x and 6x are the purchased-credit and API rates. A Geeky · Normal run on `gpt-6.1-sol-fast` used about 60% of a weekly limit while the shown cost tracked the lower rate.

### Why an extension could not handle it

- The multiplier is applied inside the adapter after the terminal usage event; an extension never sees the pre-multiplier cost.

### Expected merge conflict zones

- LOW: `getServiceTierCostMultiplier` in `openai-codex-responses.ts`.

## 2026-10-18 - Anthropic request bodies are gzip-compressed where the endpoint accepts it (senpi#3643)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: `createClient` receives `withGzipRequestBodies(options.fetch)` when `getAnthropicCompat(model).supportsGzipRequestBody` is true, so the SDK's fetch sends 4096+ character bodies with `Content-Encoding: gzip`.
- `packages/ai/src/api/warm-prompt-cache.ts`: the Anthropic prewarm client wraps its fetch the same way.

### Why

- Claude Code 2.1.302 gzips first-party request bodies; long sessions re-upload 0.5-8 MB of JSON per turn, which gzip shrinks 2.2x at the median (measured in senpi#3643).

### Why an extension could not handle it

- The SDK client and its fetch are built inside the adapter; an extension can supply `options.fetch` per call but cannot apply a per-model compat default to every request and to the prewarm.

### Expected merge conflict zones

- LOW: `packages/ai/src/api/anthropic-messages.ts` import block and the `createClient(...)` call in `openClient`; `packages/ai/src/api/warm-prompt-cache.ts` import block and the `new Anthropic({ fetch })` line.

## 2026-10-14 - Shared Vertex ADC resolution for Model Garden open models

### What changed

- `packages/ai/src/api/google-vertex.ts`: `buildGoogleAuthOptions` and the GOOGLE_CLOUD_PROJECT/GCLOUD_PROJECT lookup move to the new fork-only, browser-safe `google-vertex-env.ts` and are imported back, unchanged in behavior.
- `packages/ai/src/api/google-vertex-adc.ts` (fork-only): `getVertexAdcAccess` returns an ADC access token, target project and quota project through google-auth-library, the same credential chain `@google/genai` uses; it is Node-only and reached solely through its lazy boundary `google-vertex-adc.lazy.ts`, so browser bundles that include `google-vertex.ts` never pull google-auth-library.

### Why

- `packages/ai/src/api/google-vertex.ts`: sharing its credential and project environment helpers lets the `vertex-model-garden` builtin call Vertex Model Garden open models through the OpenAI-compatible endpoint with a bearer token, without a second credential path.

### Why an extension could not handle it

- `packages/ai/src/api/google-vertex.ts`: the extension owns registration and transport, but the credential and project environment helpers it must reuse were private to this adapter; sharing them requires moving them to an importable module.

### Expected merge conflict zones

- LOW: `packages/ai/src/api/google-vertex.ts`, the import block and the two helper bodies (`buildGoogleAuthOptions`, `resolveProject`).

## 2026-10-21 - Advertised [CC] floor 2.1.306 (senpi#3854)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: `claudeCodeVersion` moves 2.1.296 -> 2.1.306 to match the @anthropic-ai/claude-agent-sdk 0.3.306 bump in `packages/coding-agent/package.json` (and its regenerated `install-lock`).

### Why

- The Releasability gate's SDK currency check failed on main once 0.3.305/0.3.306 were published; the floor must track the pinned SDK's shipped [CC] version (senpi#2033).

### Why an extension could not handle it

- The advertised [CC] identity is a build-time constant; it is not runtime extension surface.

### Expected merge conflict zones

- The single `claudeCodeVersion` declaration line.


## 2026-10-13 - Advertised [CC] floor 2.1.296 (senpi#3258)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: `claudeCodeVersion` (the bundled [CC] version and the floor of the advertised `claude-cli/<version>`) moves 2.1.292 -> 2.1.296 to match the @anthropic-ai/claude-agent-sdk 0.3.296 bump in `packages/coding-agent/package.json`.

### Why

- The floor must track the pinned claude-agent-sdk's shipped [CC] version; the currency regression (senpi#2033) floors the advertised version at the SDK's and fails when they drift.

### Why an extension could not handle it

- The advertised [CC] identity is a build-time constant a downstream installer rewrites byte-for-byte; it is not runtime extension surface.

### Expected merge conflict zones

- The single `claudeCodeVersion` declaration line.


## 2026-10-12 - Recover from expired native web search payloads (senpi#3201)

### What changed

- `packages/ai/src/api/anthropic-web-search-expiry.ts`: new fork-only helpers. `isExpiredWebSearchContentError` matches `400 ... Invalid \`encrypted_content\` in \`search_result\` block`; `expiredWebSearchReplayIds` returns the `tool_use_id`s of the web search results replayed at or before the rejected `messages.N` index (every result when the index is missing); `demoteExpiredWebSearchReplay` rewrites those pairs to text (`Searched the web for: <query>` plus a list of result titles and URLs).
- `packages/ai/src/api/anthropic-messages.ts`: when a request fails with that 400, `stream` marks the newly expired search ids, retries with them demoted, and repeats while the error names a not-yet-demoted search. The ids are remembered per (session, base URL, model) in `expiredWebSearchReplays`, cleared by the same session-resource cleanup as the other replay fallbacks. Search results that were never rejected keep replaying byte-for-byte (#208).
- `packages/ai/test/anthropic-web-search-expiry.test.ts`: a local endpoint that rejects the stale payload proves the retry, that the newer search pair keeps its `encrypted_content`, the session memory, and that an unrelated 400 is not retried.

### Why

- Live 2026-10-12 (claude-opus-5-5 through a multi-account Anthropic gateway): a web search at 08:10:42Z replayed fine until 08:15:37Z, then every same-model request failed with `messages.37.content.0: Invalid \`encrypted_content\` in \`search_result\` block`. The payload is only valid for the account that produced it; when the gateway's candidate pool no longer contained that account, every remaining account rejected it (five 400s on one request). History only grows, so the session failed on that model until a cross-model fallback dropped the blocks, then failed again after the fallback reverted. The gateway now degrades such replays itself, but any account change (credential rotation, another gateway, a re-login) hits the same rejection in the client. Stripping only `encrypted_content` (#150) is rejected because the field is required.

### Why an extension could not handle it

- The rejection is decided by the wire payload the provider assembles from history; an extension's `before_provider_request` hook cannot see the HTTP error to retry, and demoting every search up front would discard valid page contents.

### Expected merge conflict zones

- LOW: one more `Set` beside `toolReferenceReplayFallbacks` and its cleanup loop, one demotion call in `createRequest`, and one retry branch in the fork-only retry block; `anthropic-web-search-expiry.ts` is fork-only.

## 2026-10-12 - Remove the /llama llama.cpp integration (senpi#3202)

### What changed

- `packages/ai/src/api/llama-cpp-classify.ts`: deleted. This classifier API existed only to back the removed `/llama` extension; it had no consumers outside it.
- `packages/ai/src/api/llama-cpp-classify.lazy.ts`: deleted alongside its eager twin.

### Why

- `packages/ai/src/api/llama-cpp-classify.ts`: Q ordered removal of the `/llama` feature; this backend had no other consumers.
- `packages/ai/src/api/llama-cpp-classify.lazy.ts`: the lazy entry point exists only for that deleted backend.

### Why an extension could not handle it

- `packages/ai/src/api/llama-cpp-classify.ts`: an extension cannot remove a shipped API implementation.
- `packages/ai/src/api/llama-cpp-classify.lazy.ts`: an extension cannot remove its shipped lazy entry point.

### Expected merge conflict zones

- `packages/ai/src/api/llama-cpp-classify.ts`: deleted; upstream edits will conflict.
- `packages/ai/src/api/llama-cpp-classify.lazy.ts`: deleted alongside.

## 2026-10-11 - Replay opted-in GLM server-result pairs (senpi#3125 delta)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: native replay predicates moved to `anthropic-native-replay-blocks.ts`. An opted-in same-model GLM native `tool_result` is paired with its preceding `server_tool_use` and replays unchanged; disabled routes strip the search pair.

### Why

- The live z.ai Anthropic coding-plan response returns `tool_result`, not `web_search_tool_result`, even with a zero search usage counter. The old allowlist dropped its result and the now-unpaired use on the next request.

### Why an extension could not handle it

- The provider adapter owns native response capture and final transcript replay.

### Expected merge conflict zones

- Native replay predicates and pairing classification.

## 2026-10-11 - Server search wire type and replay (senpi#3122)

### What changed

- `packages/ai/src/api/openai-responses.ts`: treats current `web_search` and legacy preview declarations as native search under the exact endpoint's capability gate. Resolves the optional `webSearchToolType` declaration without adding capability by URL inference.
- `packages/ai/src/api/openai-responses-shared.ts`: replays completed/failed `web_search_call` items only on the same originating provider/API/model, preserving native result state while preventing cross-provider leakage.
- Related focused Responses compatibility, same-route replay and foreign-route tests passed; a real ChatGPT subscription search and output-item replay returned HTTP 200.

### Why

The active model should search in-turn, with valid replay on its next request.

### Why an extension could not handle it

The API adapters own final wire filtering and conversion of stored native blocks.

### Expected merge conflict zones

The native tool-type predicate, compatibility defaults, and provider-native input conversion branch.

## 2026-10-10 - allowed_tools only on the native OpenAI endpoint, with a refusal fallback (senpi#3080)

### What changed

- `packages/ai/src/api/openai-responses.ts`: `getCompat` resolves `supportsAllowedTools` through `supportsAllowedToolChoice`, which now also requires a native OpenAI API host (`api.openai.com` or a regional `*.api.openai.com`). A flagged model behind a Responses-compatible gateway is never sent `allowed_tools`; the session and the agent loop use the same predicate and send only the active tools there.
- `packages/ai/src/api/openai-responses.ts`: `applyAllowedToolsChoice` and its helpers moved to the fork-only `openai-responses-allowed-tools.ts`. A request carrying `tool_choice: allowed_tools` that is refused with an HTTP 400, or by a WebSocket error event before any content, is sent once more over HTTP with top-level function and custom tools restricted to the allowed ones and no `tool_choice`. The model (api, provider, baseUrl, id) is then remembered for the process, so later requests go straight to the restricted shape. A retry that fails too records nothing, and outer provider retries resend the restricted request. Tools that transcript items load in place are not filtered.

### Why

An `openai/gpt-6.1-sol` session whose `openai` provider pointed at a Responses-compatible gateway failed every turn with `Invalid value: 'allowed_tools'` (param `tool_choice.type`) until its goal hit the continuation cap. A provider `baseUrl` override keeps the catalog compat, which flags every cache-write-priced `openai` row `supportsAllowedTools`, and nothing recovered when an endpoint rejected the choice.

### Why an extension could not handle it

`tool_choice` is built after `onPayload` returns, and the retry depends on the provider's response, so a `before_provider_request` hook can neither see nor recover the refused request.

### Expected merge conflict zones

- The request send block in `stream` (the WebSocket catch, `createRequest` and the `start` push), and the import list.

## 2026-10-09 - Gemini 3+ replays unsigned tool-call steps as text (Vertex 400 fix)

### What changed

- `packages/ai/src/api/google-shared.ts`: `convertMessages` gains `requiresThoughtSignatureReplay` (Gemini major version >= 3). When an assistant step in the current turn (after the last user message carrying content) lacks a valid thought signature on its first tool call, the step is replayed as text rather than unsigned `functionCall` parts: each call becomes `[Tool Call: <name> (id: <id>)]` and its paired result `[Tool Result: <name> (id: <id>)]` (`textToolCallIds` preserves pairing). Earlier turns retain structured function calls. If tool results contain images and the model supports them, `inlineData` parts are appended in the same user turn; if images exist but the model does not support them, `transform-messages.ts` has already replaced them with placeholder text before this converter runs, so the unreachable non-vision placeholder branch was dropped. The current-turn boundary is the last user message that carries content, so a user turn holding only an image (a pasted screenshot) also ends the current turn; empty user messages are not boundaries.

### Why

Gemini 3+ strictly validates replayed tool calls: the first `functionCall` part of every step in the current turn must carry the thought signature the model returned, or Vertex/AI Studio answer 400 "Function call is missing a thought_signature in functionCall parts" (enforced even at MINIMAL thinking; https://docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures). A session that switches to a Gemini 3 model mid-thread replays tool-call steps recorded by other models, which carry no signature, causing every subsequent Gemini turn to fail with this 400 (reproduced from cross-provider history replayed after a mid-session model switch). The documented `skip_thought_signature_validator` escape hatch is rejected by Vertex, which is why upstream removed it (pi-mono #4032); text replay is the remaining documented-safe shape ("either include the full context or omit it entirely"). Earlier turns do not require thought signatures and remain structured.

### Why an extension could not handle it

The signature replay decision lives in the provider adapter's message conversion, which runs after every extension hook; extensions only see the already-built request.

### Expected merge conflict zones

- LOW: the `block.type === "toolCall"` branch and the new `textToolCallIds` set in `convertMessages`, plus the top of the `msg.role === "toolResult"` branch, in `packages/ai/src/api/google-shared.ts`.

## 2026-10-09 - Restore api-tracker coverage for upstream-modified paths (senpi#3006)

### What changed

- `packages/ai/src/api/azure-openai-responses.ts`: [OI]-family adapter divergence (option normalization, extraBody and reasoning ladders) carried through the v0.99.1 sync.
- `packages/ai/src/api/cloudflare.ts`: Cloudflare base-URL routing on the v0.99.1 core.
- `packages/ai/src/api/constrained-sampling.ts`: `constrainedSampling: false` honored as an explicit opt-out, distinct from absent, in the strict-JSON and grammar resolvers.
- `packages/ai/src/api/github-copilot-headers.ts`: Copilot refusal explanation and one re-exchange of a token GitHub refuses (senpi#2297).
- `packages/ai/src/api/google-generative-ai.ts`, `packages/ai/src/api/google-shared.ts`, `packages/ai/src/api/google-vertex.ts`: Google adapter re-divergence (FinishReason exhaustiveness, same-role message folding) carried through the v0.99.1 sync.
- `packages/ai/src/api/openai-completions.ts`: forced tool_choice fallback, in-band refusal retry, reasoning_details replay, endpoint-advertised reasoning efforts, and gateway prompt-cache parsing.
- `packages/ai/src/api/openai-prompt-cache.ts`: [OI] adds `applyChatGptSubscriptionCacheAffinityHeaders`, which sets the session-id, thread-id and x-client-request-id headers from the session id for prompt-cache affinity.
- `packages/ai/src/api/openai-responses-shared.ts`: Astra Ultrafast tier, prefix prewarm with prompt_cache_diagnostics, nested WebSocket error surfacing, and the completion-phase watchdog.
- `packages/ai/src/api/openai-responses.lazy.ts`: lazy Responses loader prewarmed with the GPT-5.6+ prefix (senpi#2096).
- `packages/ai/src/api/openrouter-images.ts`: OpenRouter images on the v6 model surface.
- `packages/ai/src/api/pi-messages.ts`: model-only text audience without changing provider payloads.
- `packages/ai/src/api/simple-options.ts`: context-exhausted refusal, not a shrink to one token.
- `packages/ai/src/api/transform-messages.ts`: cross-provider message transform contract preserving redacted thinking on same-model transforms.

These files were covered by the parent tracker until senpi#2895 added this nearer tracker without listing them, hiding them from the audit's exact-nearest-tracker rule.

### Why

The repository audit requires every upstream-modified production path to be named by an entry in its exact nearest changes.md tracker. senpi#2895 introduced this tracker and named only the files it touched, so the 15 pre-existing upstream-modified files beneath it lost the coverage the parent tracker had provided and were reported uncovered.

### Why an extension could not handle it

changes.md coverage is fork-owned documentation metadata; no extension or runtime hook can supply it.

### Expected merge conflict zones

- The context-room clamp in `packages/ai/src/api/simple-options.ts` (max-token clamping moved to `context-room.ts` and re-exported), against upstream changes to the token-budget options; and the cache-affinity header helper in `packages/ai/src/api/openai-prompt-cache.ts`, against upstream changes to the prompt-cache header set.
- The forced-`tool_choice` fallback and `reasoning_details` replay logic in `packages/ai/src/api/openai-completions.ts`, against upstream Completions changes.
- The Responses shared helpers (tool placement, prefix prewarm, completion-phase watchdog) in `packages/ai/src/api/openai-responses-shared.ts`, against upstream Responses changes.
- The Google conversion/thinking-level logic in `packages/ai/src/api/google-shared.ts`, `packages/ai/src/api/google-generative-ai.ts`, and `packages/ai/src/api/google-vertex.ts`, against upstream Google adapter changes.
- The cross-provider message coercion in `packages/ai/src/api/transform-messages.ts`, against upstream message-shape changes.

## 2026-10-08 - Sol Ultrafast uses published sixfold pricing (senpi#2975)

### What changed

- `packages/ai/src/api/openai-responses.ts` and `packages/ai/src/api/openai-codex-responses.ts`: Ultrafast estimated costs apply the published 6x Standard multiplier to GPT-6.1 Sol as well as GPT-6 Astra. The pricing lookup uses `upstreamModelId ?? id`, covering pinned aliases while leaving the wire request unchanged.

### Why

- [OpenAI's pricing page](https://developers.openai.com/api/docs/pricing) now lists Sol Ultrafast at $12/$0.60/$15/$60 per million input/cached-input/cache-write/output tokens, and $24/$1.20/$30/$90 for long context. Both tables are 6x Standard. Matching only the catalog id undercounted the native alias by sixfold.

### Why an extension could not handle it

- Both adapters calculate streamed usage costs internally after response processing.

### Expected merge conflict zones

- LOW: `getServiceTierCostMultiplier` and `applyServiceTierPricing` in both adapters.

## 2026-10-08 - A configured anthropic-beta header is merged with the betas the request body needs (senpi#2957)

### What changed

- `packages/ai/src/api/anthropic-messages.ts` `getBetaFeatures`: a configured `anthropic-beta` header (model `headers` or per-request `options.headers`) used to replace the whole computed beta list. It now owns only the optional betas, and the betas the request body depends on are appended to it, de-duplicated, configured order first. Those betas come from the request shape `buildParams` decided (`BetaDependentShape`):
  - OAuth identity;
  - mid-conversation effort markers, plus thinking binding when thinking is on;
  - native tool changes;
  - `fallbacks` in the body (`server-side-fallback-2026-07-01`, which a configured header also dropped before).

  Interleaved thinking is stripped from a configured list on adaptive models, as it already was from the client headers.
- `buildParams`: `anthropic-beta: null` makes the request take a shape that needs no beta:
  - the current tool list instead of native tool changes;
  - top-level effort instead of per-message effort markers and `block_binding`;
  - no `fallbacks`.

  The client-level fallback beta follows the same rule. Only an OAuth token, whose credential depends on its identity betas, still fails, before sending, with an error that names them.

### Why

A proxy route that sets its own `anthropic-beta` header dropped `mid-conversation-output-config-2026-07-01` while senpi still sent the mid-conversation effort message. Claude Haiku, Opus and Sonnet 5.5 then failed the first request with `400 messages.1.output_config: Extra inputs are not permitted`. A `null` header must keep working: a request it would otherwise invalidate switches shape instead of failing.

### Why an extension could not handle it

The beta list and the request shape are assembled inside the provider's request builder, after every extension hook has run.

### Expected merge conflict zones

- `getBetaFeatures` (with `configuredBetaHeader`, `defaultOptionalBetas`) and the `nativeToolChanges` / effort / `fallbacks` decisions in `buildParams`.

## 2026-10-08 - Claude Haiku 5.5 joins the adaptive-only families (senpi#2892)

### What changed

- `packages/ai/src/api/anthropic-messages.ts`: `ADAPTIVE_THINKING_MODEL_MARKERS` and `NATIVE_XHIGH_EFFORT_MODEL_MARKERS` gain `haiku-5-5`, and `DISABLED_THINKING_REJECTING_MODEL_MARKERS` gains `haiku-5-5` / `haiku-5.5`, so a Haiku 5.5 row without generated compat (a `models.json` entry, a gateway row) sends adaptive thinking with an effort instead of `budget_tokens` and pins effort `low` for a thinking-off turn instead of `thinking.type: "disabled"`.
- `packages/ai/src/api/anthropic-messages.ts`: the `DISABLED_THINKING_REJECTING_MODEL_MARKERS` comment says which entries the live 400 verified (Fable 5, Opus 5.5, Sonnet 5.5), and that Haiku 5.5 is listed by choice: its docs accept `disabled` at effort `high` or below, and a real thinking-off is senpi#2927.
- `packages/ai/src/api/anthropic-messages.ts`: the managed-effort branch comment no longer claims these families accept `thinking.type: "disabled"`; it names `disableThinkingForRequest` as the thinking-off path.
- `packages/ai/src/api/bedrock-converse-stream.ts`: `supportsAdaptiveThinking`, `supportsNativeXhighEffort` and `rejectsDisabledThinking` match `haiku-5-5` (and the dotted spelling for the last), for the same reason on Bedrock Converse.

### Why

Claude Haiku 5.5 rejects `thinking: {type: "enabled", budget_tokens}` (400) and documents only an unset or adaptive `thinking` with `output_config.effort` low..max. It accepts forced `tool_choice`, so `FORCED_TOOL_CHOICE_REJECTING_MODEL_ID` in `utils/prompt-cache-ttl.ts` deliberately stays unchanged.

### Why an extension could not handle it

The family marker lists are private to the API adapters.

### Expected merge conflict zones

- The three marker arrays in `anthropic-messages.ts`; the three family predicates in `bedrock-converse-stream.ts`.

## 2026-10-08 - Per-message Anthropic effort reaches the wire (senpi#2912)

### What changed

- `packages/ai/src/api/anthropic-tool-references.ts`: `demoteUnavailableToolReferences` drops a message only when the demotion itself emptied it. A message that arrived with `content: []` (the per-message effort marker) passes through untouched. Side effect: a non-marker empty message (one an `onPayload` hook adds; `convertMessages` never produces one) now also reaches the API instead of being dropped silently.
- `packages/ai/src/api/anthropic-tool-references.ts`: the all-references-gone decision for a native search pair is collected over the whole request instead of per message. A pair can span two assistant messages (a deferred server tool resumes in the continuation), and the `server_tool_use` left alone in the earlier message was kept while its result was demoted to text, an unpaired use. Now it is dropped too, and the message it emptied is removed. That is the only rewrite that empties a message.
- `packages/ai/src/api/anthropic-messages.ts`: `managedEffortForRequest` decides the effort of a per-message-effort request once, for both the active marker (`buildParams`) and the recorded `providerThinkingLevel` (`stream`). That is the caller's effort with thinking on, `low` for a thinking-off turn on a family that cannot disable thinking, and none when thinking is disabled. `disableThinkingForRequest` removes every effort marker when it emits `thinking: { type: "disabled" }` (the same rule as senpi#1399).

### Why

The demotion pass (5ecb30463) dropped every message whose rebuilt content was empty. Per-message effort markers (4e69b0c28) are deliberately content-less, so every marker was deleted after `onPayload`, and every catalog row with per-message effort (Opus 5 / 5.5, Sonnet 5.5, Fable 5.1) always ran at the top-level effort `high`. Once the markers reach the wire, a thinking-off turn must not carry a contradicting marker: the active marker said `high` beside the pinned top-level `low`, and historical markers beside `thinking.type: "disabled"` are a 400.

### Why an extension could not handle it

Both passes run inside the provider's request pipeline after every extension hook (`onPayload`).

### Expected merge conflict zones

- `demoteUnavailableToolReferences`'s empty-message check in `anthropic-tool-references.ts`.
- `disableThinkingForRequest`, the `providerThinkingLevel` line in `stream` and the `activeEffort` line in `buildParams` in `anthropic-messages.ts`.

## 2026-10-07 - Lazy request setup preserves OAuth retry diagnostics (senpi#2893)

### What changed

- `packages/ai/src/api/lazy.ts`: attach the fixed OAuth-unavailable diagnostic with provider-only details when asynchronous authentication setup fails transiently.

### Why

The lazy stream converted the branded auth error into plain text, causing an immediate fallback instead of same-model recovery.

### Why an extension could not handle it

The lazy setup converter owns the assistant message before session retry hooks see it.

### Expected merge conflict zones

- `createSetupErrorMessage` in `lazy.ts`.

## 2026-10-08 - Mistral sends consecutive user turns as one user message (senpi#2920)

### What changed

- `packages/ai/src/api/mistral-conversations.ts`: `toChatMessages` appends every user turn through `appendUserMessage`, which merges it into the previous message when that message is also a user message (string content becomes a text chunk), as the OpenAI Chat converter does for non-OpenAI endpoints.

### Why

The coding agent now sends a blocking ask-user answer's own words as a user message right after the tool results, so a following steer or prompt produced two user messages in a row; Mistral's role-order rules are not documented to accept that.

### Why an extension could not handle it

The Mistral message mapping runs inside the provider adapter after every extension hook.

### Expected merge conflict zones

- LOW: the `msg.role === "user"` branch of `toChatMessages` and the new `appendUserMessage` helper above it in `mistral-conversations.ts`.

## 2026-10-13 - Generation-4 ids use discrete thinking levels (senpi#3292)

### What changed

- `packages/ai/src/api/google-shared.ts`: `usesGoogleThinkingLevel` also matches generation-4 and later ids through `isGoogleGeneration4OrLaterModelId` (`packages/ai/src/google-thinking-generation.ts`, anchored to a complete id or a `models/` namespace), so both adapters (`google-generative-ai`, `google-vertex`) send `thinkingLevel` and, when thinking is off, clamp to the lowest supported level instead of sending `thinkingBudget`.

### Why

The provider documents that its generation-4 models support only `LOW`, `MEDIUM` and `HIGH`, and reject a thinking budget (or `MINIMAL`) with HTTP 400. Under the generation-3-only match, every request to those models failed.

### Why an extension could not handle it

The thinking wire form is chosen inside the shared Google request builder, below any extension hook.

### Expected merge conflict zones

The id matchers in `usesGoogleThinkingLevel`.

## 2026-10-16 - One mid-stream WebSocket drop no longer moves a chatgpt-subscription session to SSE (senpi#3442)

### What changed

- `packages/ai/src/api/openai-codex-responses.ts`: the WebSocket catch block passes the failure phase (`before_message_stream_start` or `after_message_stream_start`) to `recordWebSocketFailure`, and a completed WebSocket response calls `recordWebSocketSuccess`.
- `packages/ai/src/api/openai-codex-responses/fallback-state.ts`: `recordWebSocketFailure` takes that phase. A failure before output still arms the 60 s SSE cooldown at once. A failure after output starts arms it only on the second one in a row (`CODEX_WEBSOCKET_MID_STREAM_FAILURES_BEFORE_FALLBACK`); `recordWebSocketSuccess` and `clearWebSocketFallbackState` reset the run.

### Why

Every mid-stream close (1006 reset, 1011, 1001, even 1000) armed the cooldown, so the agent's retry of that turn and every request in the next minute went over SSE. Upstream Codex retries a dropped stream on a fresh WebSocket and switches to HTTPS only after `stream_max_retries` (`codex-rs/core/src/responses_retry.rs`). A before-output failure keeps the cooldown because that same request is served over SSE with no visible error.

### Why an extension could not handle it

Transport selection and the fallback cooldown live inside the provider adapter, below every extension hook.

### Expected merge conflict zones

- MEDIUM: the WebSocket `catch` block in `stream()` of `openai-codex-responses.ts` (upstream calls a two-argument `recordWebSocketFailure` that adds the session to a permanent fallback set).
- LOW: `fallback-state.ts` has no upstream counterpart.

## 2026-10-18 - ChatGPT usage-limit refusals name the limit and the next step (senpi#3615)

### What changed

- `packages/ai/src/api/openai-codex-responses.ts`: `parseErrorResponse` takes the response headers and delegates the usage-limit wording to `describeChatGptUsageLimitResponse`; the in-stream `error` event branch uses `describeChatGptUsageLimitEvent` for a `usage_limit_reached`/`usage_not_included` event before falling back to the `Codex error:` text.
- `packages/ai/src/api/chatgpt-usage-limit.ts` (fork-only): reads `x-codex-rate-limit-reached-type` and `x-codex-credits-has-credits` next to the body's `plan_type` and `resets_at`, and states the workspace-credits, spend-cap, has-credits or plan case plus the ways to keep going. Codex's free-form `x-codex-promo-message` is left out: a model name in it would make the fallback layer scope the limit to one model. Its closing sentence starts with `ACCOUNT_LIMIT_NEXT_STEP_LEAD` from `utils/provider-failure-description.ts`, whose account-limit projection keeps any message carrying that lead as written (retry marker stripped) instead of replacing it with the generic switch-provider sentence (seen in CLI QA: the projection hid the new text). The dependency runs api -> utils so the `./utils/*` and `./models` entry graphs stay within budget.

### Why

Every refusal read "You have hit your ChatGPT usage limit (<plan> plan)." whether the account had credits ChatGPT did not apply, the workspace ran out of credits, or a spend cap was hit, and it never said what to do. Codex CLI reads the same headers (`codex-rs/protocol/src/error.rs`). It sends no credit opt-in flag, so the wording is the part we can match.

### Why an extension could not handle it

The error text is built inside the provider adapter from the raw response before any extension sees the failure, and the headers are gone by then.

### Expected merge conflict zones

- LOW: `parseErrorResponse` in `openai-codex-responses.ts` (signature gains `headers`) and the `type === "error"` branch of `mapCodexEvents`.

## 2026-10-19 - Debug-flagged request skeleton log for every Anthropic request (senpi#3727)

### What changed

- `packages/ai/src/api/anthropic-request-shape-log.ts` (new): when `SENPI_DEBUG_REQUEST_SHAPE` names a file, each request appends one JSON line with the time, provider, model and, per message index, the role plus each block's type and `id` / `tool_use_id`. No text, input, thinking or result content is written; the file is created with mode 0600.
- `packages/ai/src/api/anthropic-messages.ts`: `createRequest`'s `send` logs the exact params of every attempt (after every sanitizer) before calling the client, because the SDK throws on a non-2xx and the rejected attempt is the one to rebuild. Main turns, side requests (compaction, titles, summaries) and the forced-tool-choice / unsigned-thinking / expired-search retries are all covered.

### Why

A 400 named `messages.1` while the reconstructed main-turn payload had the pair at `messages.8`; without the sent shape the failing request cannot be rebuilt.

### Why an extension could not handle it

`before_provider_request` runs before the provider's own sanitizers rewrite the payload, so an extension would log a different shape than the one sent, and side requests bypass it.

### Expected merge conflict zones

- `anthropic-messages.ts`: the import block and the end of `createRequest`.
